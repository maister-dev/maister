import "server-only";

import type { PromptResult } from "@/lib/execution-host";
import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { PromptOwnerAdmission } from "@/lib/execution-host/ledger";
import type { PromptOwner } from "@/lib/execution-host/prompt-owner-contract";
import type {
  PreparedPromptOwner,
  PromptOwnerOutcome,
  PromptOwnerRegistry,
} from "@/lib/execution-host/prompt-owners";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import {
  acpContextFailureReason,
  promptContextFailureReason,
  type AcpContextFailureReason,
} from "../../../runtime/acp-context-failure";

import { applyRecordedPackageTurn, type PackageTurn } from "./package-turn";
import {
  markScratchQuestionDelivered,
  settleScratchQuestion,
} from "./structured-question";
import {
  applyScratchPromptCompletion,
  lockScratchRunRows,
} from "./turn-completion";

import {
  executionCommands,
  executionEvents,
  executionEventConsumers,
  runMessages,
  runSessionIncarnations,
  runSessions,
  runs,
  scratchRuns,
} from "@/lib/db/schema";
import {
  createPromptOwnerRegistry,
  definePromptOwnerAdapter,
  PromptOwnerInvariantError,
  PromptOwnerDeferred,
} from "@/lib/execution-host/prompt-owners";
import {
  ADMISSIBLE_PROMPT_INCARNATION_STATES,
  lockCurrentSessionAssignment,
  staleSessionBinding,
} from "@/lib/execution-host/session-binding";
import { CANONICAL_PROJECTION_CONSUMERS } from "@/lib/execution-host/events/projection-consumers";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { isFencedError } from "@/lib/execution-host/deliverer-policy";
import { isUnsettledPromptQuarantine } from "@/lib/execution-host/prompt-evidence";
import { MaisterError } from "@/lib/errors";
import { appendManagerRunStreamEvent } from "@/lib/runs/run-stream-event";
import { interpretSessionUpdate } from "@/lib/run-transcript/transcript";
import { journalFlowAssistantTurnAction } from "@/lib/studio/flow-assistant/turn";

const log = pino({
  name: "scratch-prompt-owner",
  level: process.env.LOG_LEVEL ?? "info",
});

type WakeQueuedScratchDispatch = (db: Db, runId: string) => void;

export type ScratchPromptOwner =
  | Readonly<{ variant: "initial" }>
  | Readonly<{ variant: "recovery" }>
  | Readonly<{ variant: "message"; messageId: string; sequence: number }>
  | (Readonly<{ variant: "package_initial" | "package_recovery" }> &
      PackageTurn)
  | (Readonly<{
      variant: "package_message";
      messageId: string;
      sequence: number;
    }> &
      PackageTurn);

type ScratchOwnerRef = Extract<PromptOwner, { kind: "scratch_message" }>["ref"];

const launchVariants = ["initial", "package_initial"];
const recoveryVariants = ["recovery", "package_recovery"];

/** A launch turn belongs to its placement generation; a user message belongs to
 * the durable transcript row that was accepted before dispatch. */
function scratchTurnIdentity(
  owner: ScratchPromptOwner,
  assignmentId: string,
): Readonly<{ turnId: string; promptOrdinal: number }> {
  return "messageId" in owner
    ? { turnId: owner.messageId, promptOrdinal: owner.sequence }
    : { turnId: assignmentId, promptOrdinal: 0 };
}

function packageFields(owner: ScratchPromptOwner): PackageTurn | null {
  return "localPackageId" in owner
    ? {
        localPackageId: owner.localPackageId,
        postprocessActionId: owner.postprocessActionId,
        lockGeneration: owner.lockGeneration,
      }
    : null;
}

export function scratchPromptOperationKey(
  owner: ScratchPromptOwner,
  assignmentId: string,
): string {
  const { turnId, promptOrdinal } = scratchTurnIdentity(owner, assignmentId);

  return `scratch_message:${owner.variant}:${turnId}:${promptOrdinal}`;
}

export async function admitScratchPrompt(
  tx: Db,
  client: BoundClient,
  hostSessionId: string,
  owner: ScratchPromptOwner,
): Promise<PromptOwnerAdmission> {
  const runId = client.assignment.runId;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId: client.assignment.id,
  });

  if (!assignment) throw staleSessionBinding(runId, client.assignment.id);
  await lockScratchRunRows(tx, runId);
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
  const [scratch] = await tx
    .select()
    .from(scratchRuns)
    .where(eq(scratchRuns.runId, runId));

  const pkg = packageFields(owner);

  if (
    run?.runKind !== "scratch" ||
    run.status !== "Running" ||
    !scratch ||
    !["Starting", "Running"].includes(scratch.dialogStatus) ||
    (pkg !== null && scratch.localPackageId !== pkg.localPackageId) ||
    (launchVariants.includes(owner.variant) &&
      !["launch", "legacy_backfill"].includes(assignment.placementReason)) ||
    (recoveryVariants.includes(owner.variant) &&
      !["scratch_recover", "recover", "resume"].includes(
        assignment.placementReason,
      ))
  )
    throw new PromptOwnerInvariantError("scratch_admission_generation");
  if ("messageId" in owner) {
    const [message] = await tx
      .select({ id: runMessages.id, sequence: runMessages.sequence })
      .from(runMessages)
      .where(
        and(
          eq(runMessages.id, owner.messageId),
          eq(runMessages.runId, runId),
          eq(runMessages.role, "user"),
        ),
      )
      .for("update");

    if (!message || message.sequence !== owner.sequence)
      throw new PromptOwnerInvariantError("scratch_admission_message");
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
        eq(runSessionIncarnations.executionHostId, client.host.id),
        inArray(runSessionIncarnations.state, [
          ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
        ]),
      ),
    )
    .for("update")
    .limit(1);

  if (!binding)
    throw new PromptOwnerInvariantError("scratch_admission_incarnation");
  // Cancellation is session-scoped. A retry targeting this incarnation must
  // settle before a successor can take over the session.
  const [cancel] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.executionAssignmentId, assignment.id),
        eq(executionCommands.targetSessionId, hostSessionId),
        eq(executionCommands.kind, "session.cancel"),
        inArray(executionCommands.state, ["queued", "delivering", "accepted"]),
      ),
    )
    .limit(1);

  if (cancel)
    throw new PromptIncarnationPending({
      runId,
      assignmentId: assignment.id,
      hostSessionId,
    });
  const identity = scratchTurnIdentity(owner, assignment.id);

  const common = {
    version: 1 as const,
    ...identity,
    runId,
    scratchRunId: runId,
    runSessionId: binding.session.id,
    incarnationId: binding.incarnation.id,
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
  };
  // The owner reference is a CLOSED shape (its keys drive the database check),
  // so each variant is built explicitly — never spread from the caller input.
  const ref: ScratchOwnerRef =
    owner.variant === "package_message"
      ? {
          ...common,
          ...(pkg as PackageTurn),
          variant: "package_message",
          messageId: owner.messageId,
        }
      : owner.variant === "package_initial" ||
          owner.variant === "package_recovery"
        ? { ...common, ...(pkg as PackageTurn), variant: owner.variant }
        : owner.variant === "message"
          ? { ...common, variant: "message", messageId: owner.messageId }
          : { ...common, variant: owner.variant };

  return {
    owner: { kind: "scratch_message", ref },
    logicalOperationKey: scratchPromptOperationKey(owner, assignment.id),
  };
}

/** The dialog's next turn is unlocked by this turn's own application, not by a
 * live stack that may already be gone. */
export async function prepareScratchPrompt(input: {
  db: Db;
  ref: ScratchOwnerRef;
  command: Readonly<ExecutionCommand>;
  outcome: PromptOwnerOutcome;
  wakeQueuedScratchDispatch: WakeQueuedScratchDispatch;
}): Promise<PreparedPromptOwner> {
  const { ref, command, outcome } = input;
  const packageTurn =
    outcome.state === "succeeded" &&
    outcome.response.stopReason === "end_turn" &&
    "localPackageId" in ref
      ? ref
      : null;

  let assistantEventId: string | undefined;

  if (outcome.state === "succeeded") {
    for await (const event of outcome.events) {
      if (
        packageTurn &&
        event.eventType === "session.update" &&
        interpretSessionUpdate(event.payload?.update)?.kind === "text"
      )
        assistantEventId = event.runSequence?.toString();
    }
  }

  return {
    apply: async (tx) => {
      const assignment = await lockCurrentSessionAssignment(tx, {
        runId: ref.runId,
        assignmentId: ref.assignmentId,
      });

      if (!assignment || assignment.epoch !== ref.assignmentEpoch)
        return "superseded";
      const [binding] = await tx
        .select({ id: runSessionIncarnations.id })
        .from(runSessions)
        .innerJoin(
          runSessionIncarnations,
          eq(runSessionIncarnations.runSessionId, runSessions.id),
        )
        .where(
          and(
            eq(runSessions.id, ref.runSessionId),
            eq(runSessions.runId, ref.runId),
            eq(runSessions.hostSessionId, command.targetSessionId ?? ""),
            eq(runSessionIncarnations.id, ref.incarnationId),
            eq(runSessionIncarnations.executionAssignmentId, assignment.id),
            eq(runSessionIncarnations.assignmentEpoch, assignment.epoch),
          ),
        )
        .for("update")
        .limit(1);

      if (!binding) return "superseded";
      const [run] = await tx
        .select({ runKind: runs.runKind, status: runs.status })
        .from(runs)
        .where(eq(runs.id, ref.runId));

      if (run?.runKind !== "scratch" || run.status !== "Running")
        return "superseded";
      if (outcome.state === "succeeded") {
        // No terminal event yet means the transcript cannot have caught up.
        if (!command.terminalEventId)
          throw new PromptOwnerDeferred("scratch_transcript_pending");
        const [terminal] = await tx
          .select({ sequence: executionEvents.runSequence })
          .from(executionEvents)
          .where(eq(executionEvents.id, command.terminalEventId));
        const [transcript] = await tx
          .select({ sequence: executionEventConsumers.lastRunSequence })
          .from(executionEventConsumers)
          .where(
            and(
              eq(executionEventConsumers.runId, ref.runId),
              eq(
                executionEventConsumers.consumerName,
                CANONICAL_PROJECTION_CONSUMERS.transcript,
              ),
            ),
          );

        if (
          terminal?.sequence == null ||
          transcript?.sequence == null ||
          transcript.sequence < terminal.sequence
        )
          throw new PromptOwnerDeferred("scratch_transcript_pending");
      }
      if (outcome.state === "succeeded" && ref.variant === "message")
        await markScratchQuestionDelivered(tx, ref.runId, ref.messageId, command.id);
      if (packageTurn && assistantEventId)
        await journalFlowAssistantTurnAction(tx, {
          runId: ref.runId,
          localPackageId: packageTurn.localPackageId,
          lockGeneration: packageTurn.lockGeneration,
          actionId: packageTurn.postprocessActionId,
          assistantEventId,
        });
      await settleScratchQuestion(
        tx,
        ref.runId,
        command.id,
        outcome.state === "succeeded" &&
          outcome.response.stopReason === "end_turn",
      );
      const dialogStatus = await applyScratchPromptCompletion(
        tx,
        ref.runId,
        promptContextFailureReason(outcome),
      );

      // The host terminal event precedes this transaction. Live conversations
      // must refresh again once the dialog status and output limit are visible.
      await appendManagerRunStreamEvent(tx, {
        runId: ref.runId,
        sourceKey: `scratch:prompt-applied:${command.id}`,
        event: { type: "scratch.prompt_applied" },
      });

      log.info(
        {
          runId: ref.runId,
          turnId: ref.turnId,
          promptOrdinal: ref.promptOrdinal,
          commandId: command.id,
          dialogStatus,
        },
        "scratch-prompt-result-applied",
      );

      return "applied";
    },
    // ADR-182 D-D3 caller 1: the turn that just ended hands the dialog to the
    // oldest queued message. Detached — the dispatch awaits the whole next
    // turn, and the owner application awaits this hook (C27). The queued row
    // is durable, so a process that dies first leaves it for the next send.
    afterCommit: async () => {
      if (packageTurn) {
        await applyRecordedPackageTurn(input.db, ref.runId, packageTurn);

        return;
      }
      input.wakeQueuedScratchDispatch(input.db, ref.runId);
    },
  };
}

export function createScratchPromptOwners(
  wakeQueuedScratchDispatch: WakeQueuedScratchDispatch,
): PromptOwnerRegistry {
  return createPromptOwnerRegistry([
    definePromptOwnerAdapter("scratch_message", async (context) =>
      prepareScratchPrompt({
        ...context,
        ref: context.owner.ref,
        wakeQueuedScratchDispatch,
      }),
    ),
  ]);
}

export class ScratchPromptContinuationPending extends MaisterError {
  constructor(commandId: string, cause: unknown) {
    super("PRECONDITION", "scratch prompt awaits durable owner application", {
      details: { reason: "scratch_prompt_continuation_pending", commandId },
      ...(cause instanceof Error ? { cause } : {}),
    });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** ADR-184 amendment 2026-09-28: the turn's prompt is quarantined with no
 * terminal evidence, so no feed will ever settle it. Final, not pending: the
 * send path returns the dialog to the operator with this cause. */
export class ScratchPromptQuarantined extends MaisterError {
  readonly causeCode: string | null;

  constructor(commandId: string, causeCode: string | null, cause: unknown) {
    super(
      "CONFLICT",
      "prompt terminal evidence failed its identity or agreement check",
      {
        details: {
          reason: "prompt_terminal_conflict",
          commandId,
          causeCode,
          settled: false,
        },
        ...(cause instanceof Error ? { cause } : {}),
      },
    );
    this.causeCode = causeCode;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** A turn whose driver must write nothing: its assignment was fenced by a
 * newer generation (ADR-166 E-EH-11), its prompt owner's application was
 * superseded because the run left that turn — parked by the host's permission
 * cap, terminal, or re-entered under a newer assignment — or its wait ended
 * before the owner applied, which leaves the command to the durable owner
 * worker (the agent and flow drivers' continuation rule). Crashing or
 * re-queueing from here would clobber the state another owner holds. A
 * quarantined turn's dialog is already settled by the send path. */
export function isYieldedScratchTurn(err: unknown): boolean {
  return (
    isFencedError(err) ||
    err instanceof ScratchPromptContinuationPending ||
    err instanceof ScratchPromptQuarantined ||
    (err instanceof MaisterError &&
      err.code === "CONFLICT" &&
      err.details?.reason === "prompt_owner_superseded")
  );
}

export type ScratchPromptResult =
  | PromptResult
  | { errorReason: AcpContextFailureReason; stopReason?: undefined };

export async function waitForScratchPrompt(
  db: Db,
  client: BoundClient,
  commandId: string,
  owners: PromptOwnerRegistry,
  signal?: AbortSignal,
): Promise<ScratchPromptResult | null> {
  try {
    return await client.waitForPrompt({ commandId }, { owners, signal });
  } catch (cause) {
    const [command] = await db
      .select({
        state: executionCommands.state,
        applicationState: executionCommands.applicationState,
        applicationError: executionCommands.applicationError,
        terminalEvidenceSha256: executionCommands.terminalEvidenceSha256,
      })
      .from(executionCommands)
      .where(eq(executionCommands.id, commandId));

    // A settled owner means the DOMAIN transition is durable; it does not turn
    // a failed turn into a successful one. Only a successful command may be
    // swallowed here — a definitive failure still owes the caller its rejection.
    if (
      command?.state === "succeeded" &&
      (command.applicationState === "applied" ||
        command.applicationState === "superseded")
    )
      return null;
    const errorReason = acpContextFailureReason(cause);

    if (
      errorReason &&
      command?.state === "failed" &&
      command.applicationState === "applied"
    )
      return { errorReason };
    if (!command || command.state === "failed" || command.state === "fenced")
      throw cause;
    if (isUnsettledPromptQuarantine(command))
      throw new ScratchPromptQuarantined(
        commandId,
        command.applicationError?.causeCode ?? null,
        cause,
      );
    throw new ScratchPromptContinuationPending(commandId, cause);
  }
}
