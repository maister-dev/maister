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

import { buildAuthorizedPrompt } from "./prompt-authority";
import { ANSWER_BYTES, validateAnswer } from "./answer";
import { readAuthorizedThread } from "./citations";
import { disposeConversationWorkspace } from "./disposal";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope } from "./inputs";
import { advanceConversation, turnReceipt } from "./receipts";
import {
  assertTurnStopped,
  fenceUnsentTurnCommands,
  quiesceConversation,
  type TurnGeneration,
} from "./turn-quiescence";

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
import { agentMessageText } from "@/lib/run-transcript/agent-text";

const log = pino({
  name: "private-agent-settlement",
  level: process.env.LOG_LEVEL ?? "info",
});

type Failure =
  "failed" | "crashed" | "cancelled" | "queue_expired" | "exec_expired";
type Resolution = ReturnType<typeof validateAnswer> | { disposition: Failure };
type Preparation =
  Parameters<PromptOwnerAdapter["prepare"]>[0] | PromptOwnerFailurePreparation;

function hidden(): never {
  throw conversationRefusal("conversation_resource_not_found");
}

/** Use the same lock order for a stop, a late callback and an owner coming back after a crash. */
async function lockTurn(tx: Db, runId: string) {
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
  if (!run?.conversationId || !run.executionAssignmentId) return hidden();
  const generation: TurnGeneration = {
    id: run.id,
    executionAssignmentId: run.executionAssignmentId,
    conversationId: run.conversationId,
  };
  const [assignment] = await tx
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, generation.executionAssignmentId),
        eq(executionAssignments.runId, runId),
      ),
    )
    .for("no key update");
  if (
    !assignment ||
    assignment.epoch !== 1 ||
    assignment.placementReason !== "launch"
  )
    throw new PromptOwnerInvariantError("conversation_assignment");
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
    .where(eq(threads.id, generation.conversationId))
    .for("update");
  const [turn] = await tx
    .select({
      row: turns,
      expired: sql<boolean>`coalesce(${turns.execDeadlineAt},${turns.queueDeadlineAt}) <= clock_timestamp()`,
    })
    .from(turns)
    .where(
      and(
        eq(turns.runId, runId),
        eq(turns.conversationId, generation.conversationId),
      ),
    )
    .for("update");

  if (!thread || !turn) return hidden();
  if (
    !turn.row.settledAt &&
    (assignment.state !== "active" ||
      run.status !==
        (turn.row.disposition === "queued" ? "Pending" : "Running"))
  )
    throw new PromptOwnerInvariantError("conversation_active_generation");
  return { generation, assignment, turn: turn.row, expired: turn.expired };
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
  const { generation } = locked;
  const { disposition } = result;
  const status =
    disposition === "answered" || disposition === "invalid_answer"
      ? "Done"
      : disposition === "failed"
        ? "Failed"
        : disposition === "crashed"
          ? "Crashed"
          : "Abandoned";

  await assertTurnStopped(tx, generation);
  const settled = await tx
    .update(turns)
    .set({
      disposition,
      answerPayload: result.disposition === "answered" ? result.answer : null,
      settledAt: sql`clock_timestamp()`,
    })
    .where(and(eq(turns.runId, generation.id), isNull(turns.settledAt)))
    .returning({ id: turns.runId });
  if (!settled.length)
    throw new PromptOwnerInvariantError("conversation_terminal_race");
  await tx
    .update(runs)
    .set({ status, endedAt: sql`clock_timestamp()` })
    .where(eq(runs.id, generation.id));
  const released = await releaseAssignmentForRun(
    tx,
    generation.id,
    "run_terminal",
  );

  if (released?.id !== generation.executionAssignmentId)
    throw new PromptOwnerInvariantError("conversation_release_generation");
  await advanceConversation(tx, generation.conversationId);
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
  return db.transaction(async (tx) => {
    const current = await lockTurn(tx, runId);

    if (!current.turn.settledAt || current.assignment.state !== "released")
      return false;
    if (current.turn.releasedAt) return true;
    await tx
      .update(turns)
      .set({ releasedAt: sql`clock_timestamp()` })
      .where(eq(turns.runId, runId));
    await advanceConversation(tx, current.generation.conversationId);
    log.info(
      { disposition: current.turn.disposition },
      "Released private agent turn",
    );
    return true;
  });
}

async function requestStop(
  tx: Db,
  locked: Locked,
  reason: Failure,
): Promise<void> {
  const { turn, generation, expired } = locked;

  if (turn.settledAt || turn.stopRequestedAt) return;
  if (reason === "queue_expired" && (!expired || turn.disposition !== "queued"))
    return;
  if (reason === "exec_expired" && (!expired || turn.disposition === "queued"))
    return;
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
    .where(eq(turns.runId, generation.id));
  await fenceUnsentTurnCommands(tx, generation);
  if (queued) await finish(tx, locked, { disposition: stopReason });
  else await advanceConversation(tx, generation.conversationId);
  log.info({ stopReason, queued }, "Requested private agent stop");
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
  if (!current?.executionAssignmentId || !current.stopRequestedAt) return;
  if (!current.settledAt) {
    const proven = await quiesceConversation(db, {
      ...current,
      executionAssignmentId: current.executionAssignmentId,
    });
    await db.transaction(async (tx) => {
      const locked = await lockTurn(tx, runId);
      if (locked.turn.settledAt || !locked.turn.stopRequestedAt) return;
      if (!proven) {
        if (locked.turn.disposition !== "reconciliation_required") {
          await tx
            .update(turns)
            .set({ disposition: "reconciliation_required" })
            .where(eq(turns.runId, runId));
          await advanceConversation(tx, locked.generation.conversationId);
        }
        return;
      }
      await finish(tx, locked, {
        disposition: stoppedAs(locked.turn.stopReason),
      });
    });
  }
  await releaseSettledConversation(db, runId);
}

/** The execution owner may stop a revoked turn without impersonating its former reader. */
export async function settleConversationFailure(
  db: Db,
  runId: string,
  disposition: Failure,
): Promise<void> {
  await db.transaction(async (tx) =>
    requestStop(tx, await lockTurn(tx, runId), disposition),
  );
  await completeStop(db, runId);
}

type Address = ThreadOwner & { turnId: string };

async function authorizedReceipt(tx: ExecutionDbTransaction, owner: Address) {
  const { history } = await readAuthorizedThread(tx, owner);

  if (!history.some((turn) => turn.runId === owner.turnId)) return hidden();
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
  const accepted = await db.transaction(async (tx) => {
    const locked = await lockTurn(tx, owner.turnId);
    if (locked.generation.conversationId !== owner.conversationId)
      return hidden();
    const receipt = await authorizedReceipt(tx, owner);

    if (locked.turn.settledAt || locked.turn.stopRequestedAt) return false;
    if (receipt.version !== expectedVersion)
      throw conversationRefusal("version_conflict");
    await requestStop(tx, locked, "cancelled");
    return true;
  });
  if (accepted) await completeStop(db, owner.turnId);
  const receipt = await db.transaction((tx) => authorizedReceipt(tx, owner));

  return { pending: accepted && receipt.runStatus === "Running", receipt };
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
  try {
    const current = await tx.transaction((child) =>
      buildAuthorizedPrompt(child, locked.generation.id),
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
    if (
      isMaisterError(error) &&
      [
        "PRECONDITION",
        "UNAUTHORIZED",
        "CONFLICT",
        "ACCOUNT_INACTIVE",
        "PASSWORD_CHANGE_REQUIRED",
      ].includes(error.code)
    ) {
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
  return {
    apply: async (tx) => {
      const locked = await lockTurn(tx, command.runId);

      if (
        locked.turn.settledAt ||
        locked.generation.executionAssignmentId !==
          command.executionAssignmentId
      )
        return "superseded";
      const result: Resolution = locked.turn.stopRequestedAt
        ? { disposition: stoppedAs(locked.turn.stopReason) }
        : raw === null
          ? { disposition: "failed" }
          : await tx.transaction((child) =>
              authorizeAnswer(child, locked, context, raw),
            );
      await finish(tx, locked, result);
      return "applied";
    },
    afterCommit: async () => {
      await releaseSettledConversation(db, command.runId);
    },
  };
}
