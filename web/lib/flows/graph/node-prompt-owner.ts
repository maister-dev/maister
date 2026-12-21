import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";
import type { PromptOwnerAdmission } from "@/lib/execution-host/ledger";
import type { ExecutionCommand } from "@/lib/db/schema";
import type {
  PreparedPromptOwner,
  PromptOwnerOutcome,
} from "@/lib/execution-host/prompt-owners";
import type { FlowOwnerRef } from "./prompt-owner-authority";
import type { FlowActionCompletion } from "./action-completion";
import type { FlowOutputRepairResume } from "./action-resume";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { promptContextFailureReason } from "../../../../runtime/acp-context-failure";

import { lockFlowPromptOwner } from "./prompt-owner-authority";
import { childCrashPrecededTerminal } from "./permission-park-crash";
import {
  appendAssistantSentinelOutput,
  emptySentinelOutput,
  finishSentinelOutput,
} from "./node-output-stream";

import {
  assertMemorySessionSources,
  settleMemoryInjection,
} from "@/lib/agent-memory-vault/injection";
import { assertNodePermissionContinuation } from "@/lib/execution-host/permission-handoff-source";
import {
  hitlRequests,
  nodeAttempts,
  runSessionIncarnations,
  runSessions,
  runs,
} from "@/lib/db/schema";
import {
  PromptOwnerDeferred,
  PromptOwnerInvariantError,
} from "@/lib/execution-host/prompt-owners";
import {
  ADMISSIBLE_PROMPT_INCARNATION_STATES,
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "@/lib/execution-host/session-binding";
import { agentMessageText } from "@/lib/run-transcript/agent-text";
import { isTurnLostError } from "@/lib/reconcile-evidence";
import {
  HOST_PRESSURED_REASON,
  isHostPressureFailure,
} from "@/lib/execution-host/host-pressure";
import { closeTurnLostAttempt } from "@/lib/runs/turn-lost-boundary";
import { appendCapped } from "@/lib/flows/capped-text";
import { isMaisterErrorCode } from "@/lib/errors-core";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { latestFlowQuestionAttempt } from "@/lib/execution-host/flow-question-source";
import { checkpointInterruptionReason } from "@/lib/execution-host/checkpoint-interruption";

export type NodePromptOwner = Readonly<{
  nodeAttemptId: string;
  promptOrdinal: number;
}> &
  (
    | Readonly<{ variant: "node" }>
    | Readonly<{
        variant: "permission_resume";
        hitlRequestId: string;
      }>
  );

const log = pino({
  name: "flow-node-prompt-owner",
  level: process.env.LOG_LEVEL ?? "info",
});

export function nodePromptOperationKey(owner: NodePromptOwner): string {
  return `flow_node_attempt:${owner.variant}:${owner.nodeAttemptId}:${owner.promptOrdinal}`;
}

export function assertRepairIncarnation(
  resume: FlowOutputRepairResume,
  incarnation: { id: string; acpSessionId: string | null },
): boolean {
  switch (resume.dispatchMode) {
    case "live_reuse":
      return (
        incarnation.id === resume.sourceIncarnationId &&
        incarnation.acpSessionId === resume.resumeSessionId
      );
    case "session_resume":
      return (
        incarnation.id !== resume.sourceIncarnationId &&
        incarnation.acpSessionId === resume.resumeSessionId
      );
    case "fresh_fallback":
      return (
        resume.onSessionUnavailable === "new_session" &&
        incarnation.id !== resume.sourceIncarnationId
      );
  }
}

export async function admitNodePrompt(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
  owner: NodePromptOwner,
): Promise<PromptOwnerAdmission> {
  const runId = client.assignment.runId;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId: client.assignment.id,
  });

  if (!assignment) throw staleSessionBinding(runId, client.assignment.id);
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
  const [attempt] = await tx
    .select()
    .from(nodeAttempts)
    .where(eq(nodeAttempts.id, owner.nodeAttemptId))
    .for("update");
  const resume = attempt?.actionResume;
  const permissionResume =
    (resume?.kind === "permission" || resume?.kind === "permission_continue") &&
    resume.assignmentId === assignment.id &&
    resume.promptOrdinal === owner.promptOrdinal
      ? resume
      : null;

  if (
    run?.runKind !== "flow" ||
    !(
      run.status === "Running" ||
      (run.status === "NeedsInput" && permissionResume)
    ) ||
    !attempt ||
    attempt.runId !== runId ||
    attempt.executionAssignmentId !== assignment.id ||
    !["ai_coding", "judge", "orchestrator"].includes(attempt.nodeType) ||
    attempt.status !== "Running" ||
    run.currentStepId !== attempt.nodeId ||
    attempt.actionPromptOrdinal !== owner.promptOrdinal ||
    attempt.actionCompletion !== null ||
    (owner.variant === "permission_resume"
      ? permissionResume?.hitlRequestId !== owner.hitlRequestId
      : permissionResume !== null)
  )
    throw new PromptOwnerInvariantError("node_admission_generation");
  if (resume?.kind === "node_question") {
    const { currentFlowNodeAnswer } =
      await import("@/lib/services/flow-node-answer");

    await currentFlowNodeAnswer(tx, runId, attempt.id);
  }
  await assertNodePermissionContinuation(tx, attempt, assignment);
  await assertMemorySessionSources(tx, runId, { sessionKey: attempt.id });
  const [binding] = await tx
    .select({ session: runSessions, incarnation: runSessionIncarnations })
    .from(runSessions)
    .innerJoin(
      runSessionIncarnations,
      eq(runSessionIncarnations.runSessionId, runSessions.id),
    )
    .where(
      and(
        eq(runSessions.runId, runId),
        eq(runSessions.executionAssignmentId, assignment.id),
        eq(runSessions.hostSessionId, hostSessionId),
        eq(runSessionIncarnations.hostSessionId, hostSessionId),
        eq(runSessionIncarnations.executionHostId, client.host.id),
        inArray(runSessionIncarnations.state, [
          ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
        ]),
      ),
    )
    .for("update")
    .limit(1);

  const repairResume =
    resume?.kind === "output_repair" &&
    resume.assignmentId === assignment.id &&
    resume.promptOrdinal === owner.promptOrdinal
      ? resume
      : null;

  if (
    !binding ||
    (resume?.kind === "node_question" &&
      (binding.incarnation.acpSessionId !== resume.resumeSessionId ||
        binding.incarnation.id === resume.sourceIncarnationId)) ||
    (repairResume !== null &&
      !assertRepairIncarnation(repairResume, binding.incarnation))
  ) {
    if (repairResume && binding) {
      log.error(
        {
          runId,
          nodeAttemptId: owner.nodeAttemptId,
          incarnationId: binding.incarnation.id,
          sourceIncarnationId: repairResume.sourceIncarnationId,
          dispatchMode: repairResume.dispatchMode,
          errorCode: "CONFLICT",
        },
        "output repair incarnation invariant rejected prompt admission",
      );
    }
    throw new PromptOwnerInvariantError("node_admission_incarnation");
  }

  return {
    owner: {
      kind: "flow_node_attempt",
      ref: {
        version: 1,
        nodeAttemptId: owner.nodeAttemptId,
        promptOrdinal: owner.promptOrdinal,
        ...(permissionResume
          ? {
              variant: "permission_resume" as const,
              hitlRequestId: permissionResume.hitlRequestId,
            }
          : { variant: "node" as const }),
        runId,
        runSessionId: binding.session.id,
        incarnationId: binding.incarnation.id,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
      },
    },
    logicalOperationKey: nodePromptOperationKey(owner),
  };
}

export async function prepareNodePrompt(input: {
  db: Db;
  ref: Extract<FlowOwnerRef, { variant: "node" | "permission_resume" }>;
  command: Readonly<ExecutionCommand>;
  outcome: PromptOwnerOutcome;
}): Promise<PreparedPromptOwner> {
  const { db, ref, command, outcome } = input;
  const [originalRun] = await db
    .select({
      flowRevisionId: runs.flowRevisionId,
      runKind: runs.runKind,
    })
    .from(runs)
    .where(eq(runs.id, ref.runId));

  if (originalRun?.runKind !== "flow")
    throw new PromptOwnerInvariantError("node_owner_run_missing");
  const [incarnation] = await db
    .select()
    .from(runSessionIncarnations)
    .where(eq(runSessionIncarnations.id, ref.incarnationId));

  if (!incarnation)
    throw new PromptOwnerInvariantError("node_owner_incarnation_missing");
  // ADR-177 T3.3. A lost turn is NOT a result, so it must never be decoded into
  // a `FlowActionCompletion`: the graph would fail the node, `PRECONDITION` is
  // not in `RETRYABLE_ERROR_CODES` (and a flow author cannot add it), the
  // traversal would break and `runs.status` would land `Failed` — which
  // `isRunRecoverable` refuses. This branch is what makes the sweep's
  // `evidence-applied` SKIP arm safe: it guarantees a lost turn never becomes
  // an applied completion for the continuation worker to act on.
  // ADR-183 D-M1: host pressure is classified FIRST — the park owns that
  // turn, and it is never a lost one.
  const hostPressured =
    outcome.state === "failed" && isHostPressureFailure(outcome.error);
  const turnLost =
    !hostPressured &&
    outcome.state === "failed" &&
    isTurnLostError(outcome.error);
  const crashProof =
    !hostPressured && !turnLost && command.state === "failed"
      ? await childCrashPrecededTerminal(db, command)
      : null;
  const childCrashed = crashProof !== null;
  const completion =
    turnLost || childCrashed
      ? null
      : await decodeNodePromptCompletion({
          commandId: command.id,
          promptOrdinal: ref.promptOrdinal,
          acpSessionId: incarnation.acpSessionId,
          outcome,
        });

  return {
    apply: async (tx) => {
      if (!(await lockFlowPromptOwner(tx, ref, command.targetSessionId)))
        return "superseded";
      const [run] = await tx.select().from(runs).where(eq(runs.id, ref.runId));
      const [attempt] = await tx
        .select()
        .from(nodeAttempts)
        .where(eq(nodeAttempts.id, ref.nodeAttemptId))
        .for("update");

      if (
        !attempt ||
        run?.runKind !== "flow" ||
        !["Running", "NeedsInput"].includes(run.status) ||
        run.flowRevisionId !== originalRun.flowRevisionId ||
        !["ai_coding", "judge", "orchestrator"].includes(attempt.nodeType) ||
        attempt.runId !== ref.runId ||
        attempt.executionAssignmentId !== ref.assignmentId ||
        !["Running", "NeedsInput"].includes(attempt.status) ||
        attempt.actionPromptOrdinal !== ref.promptOrdinal ||
        attempt.actionCompletion !== null
      )
        return "superseded";
      if (
        attempt.status === "NeedsInput" ||
        run.currentStepId !== attempt.nodeId
      ) {
        const [sourceQuestion] = await tx
          .select({ state: hitlRequests.activationState })
          .from(hitlRequests)
          .innerJoin(
            nodeAttempts,
            eq(nodeAttempts.id, hitlRequests.flowNodeAttemptId),
          )
          .where(
            and(
              eq(nodeAttempts.id, attempt.id),
              latestFlowQuestionAttempt(),
              sql`${hitlRequests.schema}->'flowQuestion'->>'commandId'=${command.id}`,
            ),
          )
          .limit(1);

        // A successful end_turn can arrive before its checkpoint. Keep this source result replayable
        // until the checkpoint either advances the ordinal or returns this visit to the original turn.
        if (
          sourceQuestion?.state === "pending_termination" &&
          !turnLost &&
          !childCrashed
        ) {
          throw new PromptOwnerDeferred("node_question_checkpoint_pending");
        }
        if (run.currentStepId !== attempt.nodeId && !sourceQuestion)
          return "superseded";
      }
      if (turnLost || childCrashed) {
        // Permission delivery can park this same owned turn before or after
        // preparation. Classify the immutable crash evidence independently of
        // that status; close the current park and attempt under this run lock.
        const currentCrashProof = childCrashed
          ? await childCrashPrecededTerminal(tx, command)
          : null;

        if (childCrashed && !currentCrashProof)
          throw new PromptOwnerInvariantError("node_crash_evidence_missing");
        // The SAME row set the reconcile sweep produces, written by whichever
        // of the two got here first. Only the attempt close and the run crash:
        // the owner-application layer writes the command's disposition from the
        // value returned below, so writing it here would touch one row twice in
        // one transaction.
        await closeTurnLostAttempt(tx, {
          runId: ref.runId,
          nodeAttemptId: attempt.id,
          reason: childCrashed ? "session-crashed" : "turn-lost",
          causeSource: "graph",
          fromStatuses: [run.status],
          fromAttemptStatuses: [attempt.status],
        });
        log.warn(
          {
            runId: ref.runId,
            nodeAttemptId: ref.nodeAttemptId,
            commandId: command.id,
            promptOrdinal: ref.promptOrdinal,
            fromStatus: run.status,
            ...(currentCrashProof
              ? {
                  proofKind: "accepted_session_crashed_before_terminal",
                  crashEventId: currentCrashProof.eventId,
                  crashHostSequence: currentCrashProof.crashSequence,
                  terminalEventId: currentCrashProof.terminalEventId,
                  terminalHostSequence: currentCrashProof.terminalSequence,
                  eventStreamId: currentCrashProof.streamId,
                }
              : {}),
          },
          childCrashed
            ? "node-action-session-crashed"
            : "node-action-turn-lost",
        );

        return "applied";
      }
      await tx
        .update(nodeAttempts)
        .set({ actionCompletion: completion })
        .where(eq(nodeAttempts.id, attempt.id));
      if (outcome.state === "succeeded")
        await settleMemoryInjection(
          tx,
          ref.runId,
          ref.nodeAttemptId,
          command.id,
        );
      log.info(
        {
          runId: ref.runId,
          nodeAttemptId: ref.nodeAttemptId,
          commandId: command.id,
          promptOrdinal: ref.promptOrdinal,
          ok: completion!.result.ok,
        },
        "node-action-output-applied",
      );

      return "applied";
    },
  };
}

/** Exhaust the verified event stream before returning the action snapshot.
 * Historical handoff uses this decoder without invoking the old owner apply.
 */
export async function decodeNodePromptCompletion(input: {
  commandId: string;
  promptOrdinal: number;
  acpSessionId: string | null;
  outcome: PromptOwnerOutcome;
}): Promise<FlowActionCompletion> {
  const { outcome } = input;
  const maxBytes = nodeOutputMaxBytes();
  let stdout = "";
  let sentinel = emptySentinelOutput();

  const checkpointReason =
    outcome.state === "failed"
      ? checkpointInterruptionReason(outcome.error)
      : null;

  if (checkpointReason)
    return {
      version: 1,
      commandId: input.commandId,
      promptOrdinal: input.promptOrdinal,
      result: {
        ok: false,
        stdout,
        vars: {},
        ...(input.acpSessionId ? { acpSessionId: input.acpSessionId } : {}),
        errorCode: "STEP_CHECKPOINTED",
        reason: checkpointReason,
      },
      originalOutput: finishSentinelOutput(sentinel, maxBytes),
    };

  if (outcome.state === "failed" && isHostPressureFailure(outcome.error))
    return {
      version: 1,
      commandId: input.commandId,
      promptOrdinal: input.promptOrdinal,
      result: {
        ok: false,
        stdout,
        vars: {},
        ...(input.acpSessionId ? { acpSessionId: input.acpSessionId } : {}),
        errorCode: "EXECUTOR_UNAVAILABLE",
        reason: HOST_PRESSURED_REASON,
      },
      originalOutput: finishSentinelOutput(sentinel, maxBytes),
    };

  if (outcome.state === "succeeded") {
    for await (const event of outcome.events) {
      if (event.eventType !== "session.update") continue;
      const text = agentMessageText(event.payload?.update);

      if (text === null) continue;
      stdout = appendCapped(stdout, text, 1_048_576);
      sentinel = appendAssistantSentinelOutput(
        sentinel,
        event.payload?.update,
        text,
        maxBytes,
      );
    }
  }
  const ok =
    outcome.state === "succeeded" && outcome.response.stopReason === "end_turn";
  const errorCode =
    outcome.state === "succeeded" ? "ACP_PROTOCOL" : outcome.error.code;
  const errorReason = promptContextFailureReason(outcome);

  if (!ok && !isMaisterErrorCode(errorCode))
    throw new PromptOwnerInvariantError("node_terminal_error_code");

  return {
    version: 1,
    commandId: input.commandId,
    promptOrdinal: input.promptOrdinal,
    result: {
      ok,
      stdout,
      vars: {},
      ...(input.acpSessionId ? { acpSessionId: input.acpSessionId } : {}),
      ...(!ok && isMaisterErrorCode(errorCode) ? { errorCode } : {}),
      ...(!ok && errorReason ? { errorReason } : {}),
    },
    originalOutput: finishSentinelOutput(sentinel, maxBytes),
  };
}
