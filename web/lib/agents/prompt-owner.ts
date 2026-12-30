import "server-only";

import { promptContextFailureReason } from "../../../runtime/acp-context-failure";
import { readUnsupportedAcpMessage } from "../../../runtime/unsupported-acp-message";

import type {
  AgentTurn,
  RunSessionIncarnation,
  ExecutionAssignment,
  ExecutionCommand,
} from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { BoundClient } from "@/lib/execution-host/client";
import type { ExecutionHostTransport } from "@/lib/execution-host/contracts";
import type { PromptOwnerAdmission } from "@/lib/execution-host/ledger";
import { initialAgentPromptKey, type PromptOwner } from "@/lib/execution-host/prompt-owner-contract";
import { conversationOfRun } from "@/lib/execution-host/conversation-command-authority";
import type {
  AgentFinalizationApplication,
  AgentTerminalOutcome,
} from "./finalization";
import type { AgentParkApplication } from "./park";
import type {
  PreparedPromptOwner,
  PromptOwnerAdapter,
  PromptOwnerOutcome,
  PromptOwnerRegistry,
  PromptOwnerFailurePreparation,
} from "@/lib/execution-host/prompt-owner-adapter";

import { and, desc, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { loadCompanyAgentSessionContext } from "./company-session-context";
import { prepareAgentRunFinalization } from "./finalization";
import { finishAgentContinuationOnPrompt } from "./continuation-episode";
import {
  assertAgentExecutionQuiescent,
  assertAgentSessionBindingsQuiescent,
} from "./execution-quiescence";
import {
  applyAgentPark,
  applyPersistentAgentPark,
  afterPersistentAgentPark,
} from "./park";
import {
  HOST_PARKABLE_AGENT_VARIANTS,
  settleHostParkedAgentTurn,
} from "./host-park-settlement";
import { requireAgentPermissionCompletion } from "./permission";
import {
  assertAgentResumeTurn,
  lockAgentPermissionResult,
  acknowledgeAgentPermissionResult,
} from "./permission-resume";
import { readAssignedHostCommandReceipt } from "@/lib/execution-host/default-transport";
import { confirmAssignedQuestionPromptAccepted } from "@/lib/services/hitl/assigned-question-state";

import {
  assertMemorySessionSources,
  settleMemoryInjection,
} from "@/lib/agent-memory-vault/injection";
import {
  executionAssignments,
  executionCommands,
  runMessages,
  runs,
  runSessions,
  runSessionIncarnations,
  agentTurns,
} from "@/lib/db/schema";
import { appendRunMessage } from "@/lib/execution-host/events/run-message-store";
import { steerTurnIdOfRequeueKey } from "@/lib/execution-host/steer-settlement";
import { agentPromptDispatchKey } from "./generation-turn";

import { boundPromptBody, eventHorizon } from "@/lib/flows/graph/prompt-record";
import {
  ADMISSIBLE_PROMPT_INCARNATION_STATES,
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "@/lib/execution-host/session-binding";
import {
  createPromptOwnerRegistry,
  definePromptOwnerAdapter,
} from "@/lib/execution-host/prompt-owner-adapter";
import {
  PromptOwnerInvariantError,
  PromptOwnerDeferred,
} from "@/lib/execution-host/prompt-owner-errors";
import {
  appendAssistantSentinelOutput,
  emptySentinelOutput,
  finishSentinelOutputWithCount,
} from "@/lib/flows/graph/node-output-stream";
import { agentMessageText } from "@/lib/run-transcript/agent-text";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { MaisterError } from "@/lib/errors";
import { readPromptRequest } from "@/lib/execution-host/command-request";
import { waitForPromptCompletion } from "@/lib/execution-host/deliverer";
import { isUnsettledPromptQuarantine } from "@/lib/execution-host/prompt-evidence";
import { isTurnLostError } from "@/lib/reconcile-evidence";
import { isHostPressureFailure } from "@/lib/execution-host/host-pressure";
import { projectCanonicalSessionLifecycle } from "@/lib/execution-host/events/lifecycle-projector";

const log = pino({
  name: "agent-prompt-owner",
  level: process.env.LOG_LEVEL ?? "info",
});

type InitialAgentRef = Extract<
  Extract<PromptOwner, { kind: "agent_turn" }>["ref"],
  { variant: "initial" }
>;
export type AdmittedAgentRef = Extract<
  Extract<PromptOwner, { kind: "agent_turn" }>["ref"],
  {
    variant:
      | "initial"
      | "resume"
      | "rework"
      | "live_message"
      | "persistent_message"
      | "consensus_draft";
  }
>;
export type AgentPromptSession = Pick<
  InitialAgentRef,
  | "version"
  | "runId"
  | "assignmentId"
  | "assignmentEpoch"
  | "runSessionId"
  | "incarnationId"
> &
  Readonly<{ placementReason: ExecutionAssignment["placementReason"] }>;

export { initialAgentPromptKey };

export async function lockAgentPromptSession(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
): Promise<AgentPromptSession> {
  const { session, conversationId } = await lockPromptTarget(tx, client, hostSessionId);

  if (conversationId !== null)
    throw new PromptOwnerInvariantError("conversation_turn_forbidden");

  return session;
}

async function lockPromptTarget(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
): Promise<{ session: AgentPromptSession; conversationId: string | null }> {
  const runId = client.assignment.runId;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId: client.assignment.id,
  });

  if (!assignment || assignment.epoch !== client.assignment.epoch ||
      assignment.executionHostId !== client.assignment.executionHostId)
    throw staleSessionBinding(runId, client.assignment.id);
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));

  if (run?.runKind !== "agent" || run.status !== "Running")
    throw new PromptOwnerInvariantError("agent_initial_admission_generation");
  if (run.companyId != null) {
    await loadCompanyAgentSessionContext(tx, runId);
  }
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
        eq(runSessionIncarnations.executionAssignmentId, assignment.id),
        eq(runSessionIncarnations.assignmentEpoch, assignment.epoch),
        eq(runSessionIncarnations.executionHostId, assignment.executionHostId),
        inArray(runSessionIncarnations.state, [
          ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
        ]),
      ),
    )
    .for("update")
    .limit(1);

  if (!binding)
    throw new PromptOwnerInvariantError("agent_initial_admission_session");

  const session: AgentPromptSession = {
    version: 1,
    runId,
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    runSessionId: binding.session.id,
    incarnationId: binding.incarnation.id,
    placementReason: assignment.placementReason,
  };

  return { session, conversationId: run.agentConversationId };
}

/** One first prompt belongs to the already persisted launch generation. */
export async function admitInitialAgentPrompt(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
): Promise<PromptOwnerAdmission> {
  const { session: target, conversationId } = await lockPromptTarget(
    tx,
    client,
    hostSessionId,
  );

  const { placementReason, ...session } = target;

  if (placementReason !== "launch" && (conversationId !== null || placementReason !== "legacy_backfill"))
    throw new PromptOwnerInvariantError("agent_initial_admission_generation");

  return {
    owner: {
      kind: "agent_turn",
      ref: {
        ...session,
        variant: "initial",
        turnId: session.assignmentId,
        promptOrdinal: 0,
      },
    },
    logicalOperationKey: initialAgentPromptKey(session.assignmentId),
  };
}

/** One admitted turn owns exactly one command whose request still carries its
 * immutable prompt. Every agent variant binds through this single path. */
export async function bindAgentTurnCommand(
  tx: Db,
  input: Readonly<{
    turn: Pick<
      AgentTurn,
      | "id"
      | "runId"
      | "prompt"
      | "commandId"
      | "variant"
      | "ordinal"
      | "logicalKey"
    >;
    hostKey: string;
    incarnationId: string;
    logicalOperationKey: string;
  }>,
): Promise<void> {
  const { turn } = input;
  const [command] = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, turn.runId),
        eq(executionCommands.logicalOperationKey, input.logicalOperationKey),
      ),
    );

  if (
    !command ||
    readPromptRequest(command, input.hostKey).payload.prompt !== turn.prompt
  )
    throw new PromptOwnerInvariantError(
      "agent_message_original_prompt_changed",
    );
  if (turn.commandId !== null && turn.commandId !== command.id)
    throw new PromptOwnerInvariantError("agent_message_command_changed");
  await tx
    .update(agentTurns)
    .set({
      state: "dispatched",
      commandId: command.id,
      incarnationId: input.incarnationId,
      updatedAt: new Date(),
    })
    .where(eq(agentTurns.id, turn.id));
  await recordAgentPrompt(tx, turn);
}

/** ADR-182 (owner decision Q1): every agent prompt reaches the transcript as
 * a bounded user row in the SAME transaction as its dispatch binding — a
 * rolled-back issue rolls the row back, a redelivered dispatch is a no-op
 * (`run_messages_prompt_dispatch_key_uq`). A steer's successor re-uses the
 * steer's acceptance row (`queued → prompted`) so a message is shown once —
 * and a redelivered bind of that successor finds the row already `prompted`
 * and writes nothing. */
async function recordAgentPrompt(
  tx: Db,
  turn: Pick<
    AgentTurn,
    "id" | "runId" | "prompt" | "variant" | "ordinal" | "logicalKey"
  >,
): Promise<void> {
  const steerTurnId = steerTurnIdOfRequeueKey(turn.logicalKey);

  if (steerTurnId) {
    const [steer] = await tx
      .select({ commandId: agentTurns.commandId })
      .from(agentTurns)
      .where(eq(agentTurns.id, steerTurnId));
    const [row] = steer?.commandId
      ? await tx
          .select({ id: runMessages.id, delivery: runMessages.delivery })
          .from(runMessages)
          .where(
            and(
              eq(runMessages.runId, turn.runId),
              eq(runMessages.promptDispatchKey, `steer:${steer.commandId}`),
            ),
          )
          .for("update")
      : [];

    if (row) {
      if (row.delivery === "queued")
        await tx
          .update(runMessages)
          .set({ delivery: "prompted" })
          .where(eq(runMessages.id, row.id));
      log.info(
        {
          runId: turn.runId,
          turnId: turn.id,
          messageId: row.id,
          redelivered: row.delivery !== "queued",
        },
        "agent-prompt-recorded-from-steer",
      );

      return;
    }
  }
  const bounded = boundPromptBody(turn.prompt);
  const recorded = await appendRunMessage(tx, {
    runId: turn.runId,
    nodeAttemptId: null,
    role: "user",
    content: bounded.content,
    promptDispatchKey: agentPromptDispatchKey(turn),
    supervisorEventId: await eventHorizon(tx, turn.runId),
    delivery: "prompted",
  });

  log.info(
    {
      runId: turn.runId,
      turnId: turn.id,
      variant: turn.variant,
      promptBytes: Buffer.byteLength(turn.prompt, "utf8"),
      truncated: bounded.truncated,
      sequence: recorded.sequence,
      inserted: recorded.inserted,
    },
    "agent-prompt-recorded",
  );
}

export async function admitAgentMessagePrompt(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
  turnId: string,
): Promise<PromptOwnerAdmission> {
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.id, turnId));

  if (!turn || !["live_message", "persistent_message"].includes(turn.variant))
    throw new PromptOwnerInvariantError("agent_message_variant");

  return admitAgentTurnPrompt(tx, client, hostSessionId, turnId);
}

export async function admitAgentTurnPrompt(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
  turnId: string,
): Promise<PromptOwnerAdmission> {
  const { placementReason, ...session } = await lockAgentPromptSession(
    tx,
    client,
    hostSessionId,
  );

  void placementReason;
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.id, turnId))
    .for("update");

  if (
    !turn ||
    !["claimed", "dispatched"].includes(turn.state) ||
    turn.runId !== session.runId ||
    turn.executionAssignmentId !== session.assignmentId ||
    turn.assignmentEpoch !== session.assignmentEpoch ||
    turn.runSessionId !== session.runSessionId
  )
    throw new PromptOwnerInvariantError("agent_message_admission_generation");
  await assertAgentResumeTurn(tx, turn, client.assignment);
  await assertMemorySessionSources(tx, session.runId);
  if (
    turn.variant === "initial" &&
    (turn.id !== session.assignmentId || turn.ordinal !== 0)
  )
    throw new PromptOwnerInvariantError("agent_initial_turn_identity");
  const logicalOperationKey =
    turn.variant === "initial"
      ? initialAgentPromptKey(session.assignmentId)
      : `agent_turn:${turn.variant}:${turn.id}:${turn.ordinal}`;

  // ADR-182: a steer rides its parent's prompt and never owns one.
  if (turn.variant === "consensus_draft" || turn.variant === "steer")
    throw new PromptOwnerInvariantError("agent_message_variant");
  const source = { ...session, turnId: turn.id, promptOrdinal: turn.ordinal };
  const ref: Exclude<AdmittedAgentRef, { variant: "consensus_draft" }> =
    turn.variant === "live_message" || turn.variant === "persistent_message"
      ? { ...source, variant: turn.variant, messageId: turn.id }
      : { ...source, variant: turn.variant };

  return {
    owner: {
      kind: "agent_turn",
      ref,
    },
    logicalOperationKey,
    assertCommit: async () => {
      await finishAgentContinuationOnPrompt(
        tx,
        session.runId,
        session.assignmentId,
      );
      await bindAgentTurnCommand(tx, {
        turn,
        hostKey: client.host.hostKey,
        incarnationId: session.incarnationId,
        logicalOperationKey,
      });
    },
  };
}

async function lockAgentBinding(
  tx: Db,
  ref: AdmittedAgentRef,
  targetSessionId: string | null,
  commandId: string,
): Promise<Readonly<{
  state: RunSessionIncarnation["state"];
  persistent: boolean;
}> | null> {
  if (
    ref.variant === "initial" &&
    (ref.turnId !== ref.assignmentId || ref.promptOrdinal !== 0)
  )
    throw new PromptOwnerInvariantError("agent_initial_turn_identity");
  const historical = await lockAgentPermissionResult(tx, ref.runId, commandId);

  if (historical) return historical;
  const [sourceCommand] = await tx
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, commandId));

  if (sourceCommand) await requireAgentPermissionCompletion(tx, sourceCommand);
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId: ref.runId,
    assignmentId: ref.assignmentId,
  });

  // Stop retains the active assignment until teardown is proven. The prompt
  // settled by that teardown can no longer park or finalize the Run.
  if (
    !assignment ||
    assignment.epoch !== ref.assignmentEpoch ||
    assignment.addressedStopRequestedAt
  )
    return null;
  if (
    ref.variant === "initial" &&
    !["launch", "legacy_backfill"].includes(assignment.placementReason)
  )
    return null;
  {
    const [turn] = await tx
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.id, ref.turnId))
      .for("update");

    if (
      ("messageId" in ref && ref.messageId !== ref.turnId) ||
      (!turn && ref.variant !== "initial") ||
      (turn &&
        (turn.state !== "dispatched" ||
          turn.commandId !== commandId ||
          turn.runId !== ref.runId ||
          turn.variant !== ref.variant ||
          turn.ordinal !== ref.promptOrdinal ||
          turn.executionAssignmentId !== ref.assignmentId ||
          turn.assignmentEpoch !== ref.assignmentEpoch ||
          turn.runSessionId !== ref.runSessionId ||
          turn.incarnationId !== ref.incarnationId))
    )
      return null;
    if (turn) await assertAgentResumeTurn(tx, turn, assignment);
  }
  const [run] = await tx.select().from(runs).where(eq(runs.id, ref.runId));

  if (
    run?.runKind !== "agent" ||
    !["Running", "NeedsInput"].includes(run.status)
  )
    return null;
  const [binding] = await tx
    .select({
      id: runSessionIncarnations.id,
      state: runSessionIncarnations.state,
    })
    .from(runSessions)
    .innerJoin(
      runSessionIncarnations,
      eq(runSessionIncarnations.runSessionId, runSessions.id),
    )
    .where(
      and(
        eq(runSessions.id, ref.runSessionId),
        eq(runSessions.runId, ref.runId),
        eq(runSessions.executionAssignmentId, assignment.id),
        eq(runSessions.hostSessionId, targetSessionId ?? ""),
        eq(runSessionIncarnations.id, ref.incarnationId),
        eq(runSessionIncarnations.executionAssignmentId, assignment.id),
        eq(runSessionIncarnations.assignmentEpoch, assignment.epoch),
        eq(runSessionIncarnations.executionHostId, assignment.executionHostId),
        eq(runSessionIncarnations.hostSessionId, targetSessionId ?? ""),
      ),
    )
    .for("update")
    .limit(1);

  return binding ? { state: binding.state, persistent: run.persistent } : null;
}

export async function lockAgentOwner(
  tx: Db,
  ref: AdmittedAgentRef,
  targetSessionId: string | null,
  commandId: string,
  persistent: boolean,
): Promise<boolean> {
  const binding = await lockAgentBinding(tx, ref, targetSessionId, commandId);

  if (!binding || binding.persistent !== persistent) return false;
  if (binding.state === "active" || binding.state === "created")
    throw new PromptOwnerDeferred("agent_session_teardown_pending");

  return binding.state === "exited" || binding.state === "crashed";
}

/** ADR-183 D-M3: the host parked this turn's session — its incarnation ends
 * `checkpointed` (or `lost`, when its create was projected after the turn's
 * rejection applied). A live binding means the exit is not projected yet. */
export async function lockHostParkedAgentOwner(
  tx: Db,
  ref: AdmittedAgentRef,
  targetSessionId: string | null,
  commandId: string,
): Promise<boolean> {
  const binding = await lockAgentBinding(tx, ref, targetSessionId, commandId);

  if (!binding) return false;
  if (binding.state === "active" || binding.state === "created")
    throw new PromptOwnerDeferred("agent_session_teardown_pending");

  return true;
}

/** Close only the completed turn's current process before workspace inspection.
 * The exact target and assignment fence also protect a concurrent replacement.
 */
export async function stopAgentPromptSession(
  db: Db,
  ref: AdmittedAgentRef,
  targetSessionId: string | null,
  commandId: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await projectCanonicalSessionLifecycle({ db, runId: ref.runId });
  const binding = await db.transaction((tx) =>
    lockAgentBinding(tx, ref, targetSessionId, commandId),
  );

  if (binding?.state !== "active" && binding?.state !== "created") return;
  if (!targetSessionId)
    throw new PromptOwnerInvariantError("agent_cleanup_session_missing");
  const client = await createExecutionHosts({ db }).forAssignment({
    id: ref.assignmentId,
  });
  const [deletion] = await db
    .select({ id: executionCommands.id, state: executionCommands.state })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, ref.runId),
        eq(executionCommands.executionAssignmentId, ref.assignmentId),
        eq(executionCommands.assignmentEpoch, ref.assignmentEpoch),
        eq(executionCommands.targetSessionId, targetSessionId),
        eq(executionCommands.kind, "session.delete"),
        inArray(executionCommands.state, [
          "queued",
          "delivering",
          "accepted",
          "succeeded",
        ]),
      ),
    )
    .orderBy(desc(executionCommands.createdAt))
    .limit(1);

  if (!deletion) await client.deleteSession(targetSessionId);
  // A successful DELETE is not substituted for the lifecycle proof. Its
  // original receipt is retained while bounded canonical catch-up progresses.
  for (let batch = 0; batch < 4; batch += 1) {
    signal?.throwIfAborted();
    const projection = await projectCanonicalSessionLifecycle({
      db,
      runId: ref.runId,
    });
    const current = await db.transaction((tx) =>
      lockAgentBinding(tx, ref, targetSessionId, commandId),
    );

    if (!current || (current.state !== "active" && current.state !== "created"))
      return;
    if (projection.poisoned || projection.projected === 0) break;
  }
  log.debug(
    {
      runId: ref.runId,
      assignmentId: ref.assignmentId,
      incarnationId: ref.incarnationId,
      commandId,
      deletionCommandId: deletion?.id,
    },
    "[FIX:agent-application] waiting for canonical session teardown",
  );
  throw new PromptOwnerDeferred("agent_session_teardown_pending");
}

export async function acknowledgeAgentMessage(
  tx: Db,
  ref: AdmittedAgentRef,
  commandId: string,
): Promise<void> {
  const [applied] = await tx
    .update(agentTurns)
    .set({ state: "applied", completedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(agentTurns.id, ref.turnId),
        eq(agentTurns.runId, ref.runId),
        eq(agentTurns.commandId, commandId),
        eq(agentTurns.state, "dispatched"),
      ),
    )
    .returning({ id: agentTurns.id });

  if (!applied && ref.variant !== "initial")
    throw new PromptOwnerInvariantError("agent_message_acknowledgment_changed");
  // Recovery can apply the terminal message before the driver observes admission.
  await confirmAssignedQuestionPromptAccepted(tx, {
    runId: ref.runId,
    turnId: ref.turnId,
    variant: ref.variant,
    commandId,
  });
  await acknowledgeAgentPermissionResult(tx, ref.runId, commandId);
}

export async function supersedeAgentMessage(
  tx: Db,
  ref: AdmittedAgentRef,
  commandId: string,
): Promise<"superseded"> {
  await tx
    .update(agentTurns)
    .set({
      state: "superseded",
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(agentTurns.id, ref.turnId),
        eq(agentTurns.runId, ref.runId),
        eq(agentTurns.commandId, commandId),
        eq(agentTurns.state, "dispatched"),
      ),
    );

  return "superseded";
}

/** ADR-177 T3.4 — which terminal status an agent turn produces.
 *
 * Extracted from the adapter because it is the whole of the decision and the
 * adapter's `apply` is otherwise unreachable without a live launcher: inlined,
 * the arm was one ternary that no test executed, and inverting it left the
 * suite green.
 *
 * An agent run has ONE writer here, so it keeps this choke point rather than
 * going through the flow boundary — `AgentTerminalOutcome` already admits
 * `"Crashed"`. Note the outcome also SELECTS the CAS source set
 * (`TERMINAL_CAS_SOURCE`): `Failed` admits `Running | NeedsInput` while
 * `Crashed` additionally admits `NeedsInputIdle | Review`. That widening is
 * intended — a host restart can strand a paused or reviewing agent run the
 * same way — and it is asserted, not incidental.
 *
 * `Crashed` buys an agent run no new remedy: `isRunRecoverable` resolves the
 * node kind from `resume_target_step_id`, which an agent run has none of, so it
 * stays discard-only. What it buys is TRUTH — a host restart is not the agent
 * failing — and parity with the flow path, so an operator reading two runs
 * killed by one supervisor restart sees one story.
 *
 * The command reaches `applied` on every branch: the adapter returns
 * `"applied"` and the application layer writes the disposition. That is the
 * load-bearing half, because a command left `pending` strands `owner_unapplied`
 * and blocks ever deleting the run.
 */
export function agentTerminalOutcomeFor(
  succeeded: boolean,
  outcome: PromptOwnerOutcome,
): { outcome: AgentTerminalOutcome; reason?: string } {
  if (succeeded) return { outcome: "Done" };
  if (outcome.state === "failed" && isTurnLostError(outcome.error))
    return { outcome: "Crashed", reason: "agent_turn_lost" };

  return {
    outcome: "Failed",
    reason: promptContextFailureReason(outcome) ?? "agent_prompt_failed",
  };
}

/** Settle an irrecoverable application as failure without replaying or
 * publishing output which could not pass the original result contract. */
export async function prepareAgentPromptApplicationFailure({
  db,
  owner,
  command,
  error,
  signal,
  onProgress,
}: PromptOwnerFailurePreparation<
  Extract<PromptOwner, { kind: "agent_turn" }>
>): Promise<PreparedPromptOwner> {
  if (await conversationOfRun(db, command.runId) !== null) {
    const { prepareConversationPrompt } = await import("@/lib/agent-conversations/settlement");

    return prepareConversationPrompt({db,owner,command,error,signal,onProgress});
  }
  const ref = owner.ref;

  if (ref.variant === "consensus_draft")
    throw new PromptOwnerInvariantError(
      "consensus_application_recovery_required",
    );
  signal.throwIfAborted();
  const binding = await db.transaction((tx) =>
    lockAgentBinding(tx, ref, command.targetSessionId, command.id),
  );

  if (!binding)
    return {
      apply: (tx) => supersedeAgentMessage(tx, ref, command.id),
    };
  onProgress?.("failure_session_teardown");
  await stopAgentPromptSession(
    db,
    ref,
    command.targetSessionId,
    command.id,
    signal,
  );
  await assertAgentExecutionQuiescent(db, {
    id: ref.runId,
    executionAssignmentId: ref.assignmentId,
  });
  const [run] = await db
    .select({ persistent: runs.persistent })
    .from(runs)
    .where(eq(runs.id, ref.runId));
  const persistent = run?.persistent ?? false;

  onProgress?.("failure_finalization_integrity");
  const prepared = await prepareAgentRunFinalization(ref.runId, "Failed", {
    db,
    applicationCommandId: command.id,
    reason: "owner_poisoned",
    closeOpenHitl: true,
  });

  signal.throwIfAborted();
  let application: AgentFinalizationApplication = { finalized: false };

  return {
    apply: async (tx) => {
      if (
        !(await lockAgentOwner(
          tx,
          ref,
          command.targetSessionId,
          command.id,
          persistent,
        ))
      )
        return supersedeAgentMessage(tx, ref, command.id);
      await assertAgentSessionBindingsQuiescent(tx, {
        id: ref.runId,
        executionAssignmentId: ref.assignmentId,
      });
      application = await prepared.apply(tx);
      if (!application.finalized)
        throw new PromptOwnerDeferred("agent_finalization_pending");
      await acknowledgeAgentMessage(tx, ref, command.id);
      log.warn(
        {
          runId: ref.runId,
          commandId: command.id,
          turnId: ref.turnId,
          stage: error.stage,
          causeReason: error.causeReason,
          causeCode: error.causeCode,
        },
        "[FIX:agent-application] ended quiescent Run after unrecoverable application failure",
      );

      return "applied";
    },
    afterCommit: () => prepared.afterCommit(application),
  };
}

export const agentPromptOwner = definePromptOwnerAdapter(
  "agent_turn",
  async ({ db, owner, command, outcome, signal, onProgress }) => {
    if (await conversationOfRun(db, command.runId) !== null) {
      const { prepareConversationPrompt } = await import("@/lib/agent-conversations/settlement");

      return prepareConversationPrompt({db,owner,command,outcome,signal,onProgress});
    }
    const ref = owner.ref;

    if (
      ref.variant !== "initial" &&
      ref.variant !== "resume" &&
      ref.variant !== "rework" &&
      ref.variant !== "live_message" &&
      ref.variant !== "persistent_message"
    )
      throw new PromptOwnerInvariantError("agent_variant_not_implemented");
    const [current] = await db
      .select({
        assignmentId: runs.executionAssignmentId,
        agentKind: runs.agentKind,
        projectId: runs.projectId,
        stopRequestedAt: executionAssignments.addressedStopRequestedAt,
      })
      .from(runs)
      .leftJoin(
        executionAssignments,
        eq(executionAssignments.id, runs.executionAssignmentId),
      )
      .where(eq(runs.id, ref.runId));
    // The Stop worker owns terminal workspace verification. Avoid issuing a
    // competing command, then recheck ownership under the application lock.
    if (
      current?.stopRequestedAt ||
      (current?.agentKind === "operational" &&
        current.projectId &&
        current.assignmentId !== ref.assignmentId &&
        !(await db.transaction((tx) =>
          lockAgentPermissionResult(tx, ref.runId, command.id),
        )))
    )
      return {
        apply: async (tx) => {
          if (
            await lockAgentBinding(tx, ref, command.targetSessionId, command.id)
          )
            throw new PromptOwnerDeferred("agent_finalization_pending");
          return supersedeAgentMessage(tx, ref, command.id);
        },
      };
    const maxBytes = nodeOutputMaxBytes();
    let sentinel = emptySentinelOutput();

    if (outcome.state === "succeeded") {
      for await (const event of outcome.events) {
        if (event.eventType !== "session.update") continue;
        const text = agentMessageText(event.payload?.update);

        if (text !== null)
          sentinel = appendAssistantSentinelOutput(
            sentinel,
            event.payload?.update,
            text,
            maxBytes,
          );
      }
    }
    const succeeded =
      outcome.state === "succeeded" &&
      outcome.response.stopReason === "end_turn";

    onProgress?.("permission_completion");
    await requireAgentPermissionCompletion(db, command);
    onProgress?.("session_teardown");
    if (outcome.state !== "fenced")
      await stopAgentPromptSession(
        db,
        ref,
        command.targetSessionId,
        command.id,
        signal,
      );
    const [run] = await db
      .select({
        persistent: runs.persistent,
        status: runs.status,
        companyCancellationIntent: runs.companyCancellationIntent,
      })
      .from(runs)
      .where(eq(runs.id, ref.runId));

    if (run?.companyCancellationIntent)
      throw new PromptOwnerDeferred("company_cancellation_pending");
    const persistent = run?.persistent ?? false;

    // ADR-183 D-M3: the host parked this turn under outbox pressure. The run
    // is interrupted, not finished: supersede the turn (re-queueing a message
    // as its successor) and park the run for a resume on the same ACP session.
    // A run already paused for a permission keeps ADR-180's path.
    if (
      outcome.state === "failed" &&
      isHostPressureFailure(outcome.error) &&
      HOST_PARKABLE_AGENT_VARIANTS.has(ref.variant) &&
      run?.status === "Running"
    ) {
      let application: AgentParkApplication = { parked: false };

      return {
        apply: async (tx) => {
          if (
            !(await lockHostParkedAgentOwner(
              tx,
              ref,
              command.targetSessionId,
              command.id,
            ))
          )
            return supersedeAgentMessage(tx, ref, command.id);
          await settleHostParkedAgentTurn(tx, {
            runId: ref.runId,
            turnId: ref.turnId,
            commandId: command.id,
          });
          application = await applyAgentPark(tx, ref.runId, {
            cause: "host_pressure",
          });
          if (!application.parked)
            throw new PromptOwnerDeferred("agent_park_pending");

          return "applied";
        },
        afterCommit: () => afterPersistentAgentPark(db, ref.runId, application),
      };
    }

    if (persistent && succeeded) {
      let application: AgentParkApplication = { parked: false };

      return {
        apply: async (tx) => {
          if (
            !(await lockAgentOwner(
              tx,
              ref,
              command.targetSessionId,
              command.id,
              persistent,
            ))
          )
            return supersedeAgentMessage(tx, ref, command.id);
          application = await applyPersistentAgentPark(tx, ref.runId);
          if (!application.parked)
            throw new PromptOwnerDeferred("agent_park_pending");
          await acknowledgeAgentMessage(tx, ref, command.id);
          await settleMemoryInjection(
            tx,
            ref.runId,
            ref.assignmentId,
            command.id,
          );

          return "applied";
        },
        afterCommit: () => afterPersistentAgentPark(db, ref.runId, application),
      };
    }
    const terminal = agentTerminalOutcomeFor(succeeded, outcome);
    const unsupportedAcpMessage =
      outcome.state === "failed"
        ? readUnsupportedAcpMessage(outcome.error)
        : undefined;

    onProgress?.("finalization_integrity");
    const finishedSentinel = finishSentinelOutputWithCount(sentinel, maxBytes);
    const prepared = await prepareAgentRunFinalization(
      ref.runId,
      terminal.outcome,
      {
        db,
        applicationCommandId: command.id,
        finalOutput: finishedSentinel.payload,
        finalOutputBlockCount: finishedSentinel.blockCount,
        ...(terminal.reason ? { reason: terminal.reason } : {}),
        // D-G3 (ADR-177 amendment): the boundary closes an answer the ended
        // turn can never receive. Measured: a child killed under a live host
        // fails the turn (`Failed`) with the permission row still open, a
        // restart loses it (`Crashed`); an agent run has no Recover either way.
        ...(terminal.outcome !== "Done" ? { closeOpenHitl: true } : {}),
      },
    );
    let application: AgentFinalizationApplication = { finalized: false };

    return {
      apply: async (tx) => {
        if (
          outcome.state === "fenced" ||
          !(await lockAgentOwner(
            tx,
            ref,
            command.targetSessionId,
            command.id,
            persistent,
          ))
        )
          return supersedeAgentMessage(tx, ref, command.id);
        application = await prepared.apply(tx, unsupportedAcpMessage);
        if (!application.finalized)
          throw new PromptOwnerDeferred("agent_finalization_pending");
        await acknowledgeAgentMessage(tx, ref, command.id);
        if (outcome.state === "succeeded")
          await settleMemoryInjection(
            tx,
            ref.runId,
            ref.assignmentId,
            command.id,
          );
        log.info(
          {
            runId: ref.runId,
            turnId: ref.turnId,
            commandId: command.id,
            assignmentId: ref.assignmentId,
            status: application.status,
          },
          "agent-prompt-result-applied",
        );

        return "applied";
      },
      afterCommit: () => prepared.afterCommit(application),
    };
  },
  prepareAgentPromptApplicationFailure,
);

export const agentPromptOwners = createPromptOwnerRegistry([agentPromptOwner]);

export type ConsensusDraftPromptPreparation = Omit<
  Parameters<PromptOwnerAdapter["prepare"]>[0],
  "owner"
> &
  Readonly<{
    owner: {
      kind: "agent_turn";
      ref: Extract<
        Extract<PromptOwner, { kind: "agent_turn" }>["ref"],
        { variant: "consensus_draft" }
      >;
    };
  }>;

/** S2.7 supplies the draft's parent/round fence and artifact+child transaction.
 * The common command layer verifies and fully consumes original output before
 * application; ordinary agent turns retain their existing adapter unchanged.
 */
export function createAgentPromptOwners(input: {
  prepareConsensusDraft: (
    context: ConsensusDraftPromptPreparation,
  ) => Promise<PreparedPromptOwner>;
}): PromptOwnerRegistry {
  return createPromptOwnerRegistry([
    definePromptOwnerAdapter(
      "agent_turn",
      (context) => {
        const ref = context.owner.ref;

        return ref.variant === "consensus_draft"
          ? input.prepareConsensusDraft({
              ...context,
              owner: { kind: "agent_turn", ref },
            })
          : agentPromptOwner.prepare(context);
      },
      prepareAgentPromptApplicationFailure,
    ),
  ]);
}

export class AgentPromptContinuationPending extends MaisterError {
  constructor(commandId: string, cause: unknown) {
    super("PRECONDITION", "agent prompt awaits durable owner application", {
      details: { reason: "agent_prompt_continuation_pending", commandId },
      ...(cause instanceof Error ? { cause } : {}),
    });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** ADR-184 amendment 2026-09-28: the prompt is quarantined with no terminal
 * evidence — no feed will ever settle it, so waiting is not pending but final.
 * A subclass, so a caller that does not end the run still only yields. */
export class AgentPromptQuarantined extends AgentPromptContinuationPending {
  readonly commandId: string;

  constructor(commandId: string, cause: unknown) {
    super(commandId, cause);
    this.commandId = commandId;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export async function waitForAgentPrompt(
  db: Db,
  client: BoundClient,
  commandId: string,
  signal?: AbortSignal,
): Promise<void> {
  await awaitAgentApplication(db, commandId, () =>
    client.waitForPrompt({ commandId }, { owners: agentPromptOwners, signal }),
  );
}

/** Historical evidence retains its original assignment, including its objects. */
export async function waitForHistoricalAgentPrompt(
  db: Db,
  transport: ExecutionHostTransport,
  commandId: string,
  signal?: AbortSignal,
): Promise<void> {
  await awaitAgentApplication(db, commandId, () =>
    waitForPromptCompletion({
      db,
      handle: { commandId },
      owners: agentPromptOwners,
      lookupReceipt: async (id) => {
        const [command] = await db
          .select({ assignmentId: executionCommands.executionAssignmentId })
          .from(executionCommands)
          .where(eq(executionCommands.id, id));
        if (!command) return transport.getCommandReceipt(id);
        return readAssignedHostCommandReceipt(
          db,
          command.assignmentId,
          id,
          transport,
        );
      },
      signal,
    }),
  );
}

export async function awaitAgentApplication(
  db: Db,
  commandId: string,
  wait: () => Promise<unknown>,
): Promise<void> {
  try {
    await wait();
  } catch (cause) {
    let command:
      | Pick<
          ExecutionCommand,
          "applicationState" | "applicationError" | "terminalEvidenceSha256"
        >
      | undefined;

    try {
      [command] = await db
        .select({
          applicationState: executionCommands.applicationState,
          applicationError: executionCommands.applicationError,
          terminalEvidenceSha256: executionCommands.terminalEvidenceSha256,
        })
        .from(executionCommands)
        .where(eq(executionCommands.id, commandId));
    } catch (readCause) {
      throw new AgentPromptContinuationPending(commandId, readCause);
    }
    if (
      command?.applicationState === "applied" ||
      command?.applicationState === "superseded"
    )
      return;
    if (isUnsettledPromptQuarantine(command ?? null))
      throw new AgentPromptQuarantined(commandId, cause);
    throw new AgentPromptContinuationPending(commandId, cause);
  }
}

export async function findInitialAgentPrompt(
  db: Db,
  runId: string,
  assignmentId: string,
): Promise<string | null> {
  const [command] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.ownerKind, "agent_turn"),
        eq(
          executionCommands.logicalOperationKey,
          initialAgentPromptKey(assignmentId),
        ),
      ),
    )
    .limit(1);

  return command?.id ?? null;
}

/** Raw process death cannot override an admitted command's original outcome. */
export async function agentSessionHasOwnedPrompt(
  db: Db,
  runId: string,
  sessionId: string,
): Promise<boolean> {
  const [command] = await db
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, runId),
        eq(executionCommands.kind, "session.prompt"),
        eq(executionCommands.ownerKind, "agent_turn"),
        eq(executionCommands.targetSessionId, sessionId),
      ),
    )
    .limit(1);

  return command !== undefined;
}
