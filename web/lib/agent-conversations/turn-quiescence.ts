import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, isNull } from "drizzle-orm";
import pino from "pino";

import {
  assertAgentExecutionQuiescent,
  assertAgentSessionBindingsQuiescent,
  hasAssignmentDispatchEvidence,
  hasRejectedConversationCreateEvidence,
  lockUndispatchedAgentAssignment,
  stopCurrentAgentExecution,
} from "@/lib/agents/execution-quiescence";
import {
  executionAssignments,
  executionCommands as commands,
  executionHosts,
  executionIsolationBindings as bindings,
  projectAgentConversationTurns as turns,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { redactPrivateLogger } from "@/lib/execution-host/private-logger";
import { markFailed } from "@/lib/execution-host/commands";
import {
  foldUnsentSessionIsolationRetirement,
  matchesUnsentSessionRetirement,
} from "@/lib/execution-host/isolation-retirement";
import { wasProvenUnsent } from "@/lib/execution-host/outbound-command-continuity";
import {
  PromptOwnerDeferred,
  PromptOwnerInvariantError,
} from "@/lib/execution-host/prompt-owner-errors";
import { stopProtectedCreate } from "@/lib/execution-host/stop-protected-create";

const log = pino({
  name: "private-agent-retirement",
  level: process.env.LOG_LEVEL ?? "info",
});

export type TurnGeneration = Readonly<{
  id: string;
  conversationId: string;
  executionAssignmentId: string;
}>;

/** A stop intent wins before a queued effect. Never infer non-delivery from a timeout. */
export async function fenceUnsentTurnCommands(
  tx: Db,
  run: TurnGeneration,
): Promise<void> {
  const open = await tx
    .select({ command: commands, hostKey: executionHosts.hostKey })
    .from(commands)
    .innerJoin(executionHosts, eq(executionHosts.id, commands.executionHostId))
    .where(
      and(
        eq(commands.runId, run.id),
        eq(commands.executionAssignmentId, run.executionAssignmentId),
        inArray(commands.state, ["queued", "delivering"]),
        inArray(commands.kind, [
          "session.create",
          "session.prompt",
          "workspace.prepare",
          "workspace.materialize",
          "runtime_object.reserve",
          "runtime_object.upload",
        ]),
      ),
    )
    .for("no key update", { of: commands });

  for (const { command, hostKey } of open) {
    if (!wasProvenUnsent(command)) continue;
    const isolationRetirement =
      command.kind === "session.create"
        ? await foldUnsentSessionIsolationRetirement(tx, command, hostKey)
        : undefined;
    const reason = "conversation_stop_before_delivery";
    const result = await markFailed(
      tx,
      command.id,
      command.attempts,
      {
        code: "CONFLICT",
        reason,
        details: { reason, transport: "not_sent", commandId: command.id },
        ...(isolationRetirement ? { isolationRetirement } : {}),
      },
      { transportState: "not_sent" },
    );

    if (!result.changed)
      throw new PromptOwnerDeferred("conversation_stop_retry");
  }
}

/** Any in-flight workspace preparation must settle before releasing the assignment. */
export async function hasInFlightConversationPreparation(
  tx: Db,
  run: TurnGeneration,
): Promise<boolean> {
  const [inFlight] = await tx
    .select({ id: commands.id })
    .from(commands)
    .where(
      and(
        eq(commands.runId, run.id),
        eq(commands.executionAssignmentId, run.executionAssignmentId),
        inArray(commands.kind, ["workspace.prepare", "workspace.materialize"]),
        inArray(commands.state, ["queued", "delivering"]),
      ),
    )
    .limit(1);

  return inFlight !== undefined;
}

async function neverStarted(tx: Db, run: TurnGeneration): Promise<boolean> {
  if (await hasInFlightConversationPreparation(tx, run)) return false;
  if (await lockUndispatchedAgentAssignment(tx, run)) return true;
  const [releasedAssignment] = await tx
    .select({
      id: executionAssignments.id,
      runId: executionAssignments.runId,
    })
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, run.executionAssignmentId),
        eq(executionAssignments.runId, run.id),
        eq(executionAssignments.state, "released"),
      ),
    )
    .for("no key update");
  if (
    releasedAssignment &&
    !(await hasAssignmentDispatchEvidence(tx, releasedAssignment))
  ) {
    const [binding] = await tx
      .select({ id: bindings.id })
      .from(bindings)
      .where(eq(bindings.runId, run.id))
      .limit(1);
    if (!binding) return true;
  }
  const [created] = await tx
    .select({ command: commands, binding: bindings })
    .from(commands)
    .innerJoin(bindings, eq(bindings.commandId, commands.id))
    .where(
      and(
        eq(commands.executionAssignmentId, run.executionAssignmentId),
        eq(commands.runId, run.id),
        eq(commands.kind, "session.create"),
        eq(bindings.state, "retired"),
        isNull(bindings.incarnationId),
      ),
    );

  const owner = created?.command.createIntent?.owner;
  if (
    owner?.variant !== "project_agent_conversation" ||
    owner.turnRunId !== run.id ||
    owner.conversationId !== run.conversationId
  )
    return false;

  return (
    matchesUnsentSessionRetirement(created.command, created.binding) ||
    (await hasRejectedConversationCreateEvidence(tx, {
      runId: run.id,
      conversationId: run.conversationId,
      assignmentId: run.executionAssignmentId,
    }))
  );
}

/** Recheck canonical bindings under the terminal transaction. */
export async function assertTurnStopped(
  tx: Db,
  run: TurnGeneration,
): Promise<void> {
  if (await hasInFlightConversationPreparation(tx, run))
    throw new PromptOwnerDeferred("conversation_preparation_in_flight");
  if (!(await neverStarted(tx, run)))
    await assertAgentSessionBindingsQuiescent(tx, run);
}

/** The host inventory is needed only when a process could have started. */
export async function quiesceConversation(
  db: Db,
  run: TurnGeneration,
): Promise<boolean> {
  if (await db.transaction((tx) => hasInFlightConversationPreparation(tx, run)))
    return false;
  if (await db.transaction((tx) => neverStarted(tx, run))) return true;
  const hosts = createExecutionHosts({
    db,
    logger: redactPrivateLogger(log),
  });

  try {
    const [pending] = await db
      .select({ command: commands })
      .from(commands)
      .innerJoin(turns, eq(turns.runId, commands.runId))
      .innerJoin(bindings, eq(bindings.commandId, commands.id))
      .where(
        and(
          eq(commands.runId, run.id),
          eq(commands.executionAssignmentId, run.executionAssignmentId),
          eq(commands.kind, "session.create"),
          isNull(bindings.incarnationId),
          eq(bindings.state, "pending"),
        ),
      );
    if (pending) {
      const stopped = await stopProtectedCreate(
        db,
        pending.command,
        {
          hosts,
          authorize: async (tx) => {
            const [turn] = await tx
              .select({ stopping: turns.stopRequestedAt })
              .from(turns)
              .where(
                and(
                  eq(turns.runId, run.id),
                  eq(turns.conversationId, run.conversationId),
                  isNull(turns.settledAt),
                ),
              )
              .for("share");

            if (!turn?.stopping)
              throw new PromptOwnerInvariantError("conversation_stop_inactive");
          },
        },
        log,
      );
      if (stopped === "waiting") return false;
      if (await db.transaction((tx) => neverStarted(tx, run))) return true;
    }
    await stopCurrentAgentExecution(db, run, hosts);
    await assertAgentExecutionQuiescent(db, run, undefined, hosts);

    return true;
  } catch (error) {
    if (
      !isMaisterError(error) ||
      !["EXECUTOR_UNAVAILABLE", "PRECONDITION", "CONFLICT"].includes(error.code)
    )
      throw error;
    log.error(
      { code: error.code },
      "Private session quiescence not established",
    );
    return false;
  }
}
