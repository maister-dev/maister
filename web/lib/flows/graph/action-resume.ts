import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionAssignment } from "@/lib/db/schema";
import type { FlowDriverClaim } from "./driver-claim";
import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
  OutputRepairDeficiencyRecord,
  OutputRepairDispatchMode,
  OutputRepairFailureSummary,
  OutputRepairPendingPrompt,
  OutputRepairRound,
  OutputRepairSessionUnavailablePolicy,
  OutputRepairVerifiedArtifact,
} from "./output-repair";

import { and, eq, desc, inArray } from "drizzle-orm";
import pino from "pino";

import { hasAddressedStop } from "@/lib/execution-host/command-authority";
import { assertPermissionHandoffSource } from "@/lib/execution-host/permission-handoff-source";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import {
  executionAssignments,
  executionCommands,
  hitlRequests,
  nodeAttempts,
  runSessionIncarnations,
  runSessions,
  runs,
} from "@/lib/db/schema";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owners";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";

import { assertFlowDriverCommit } from "./driver-claim";
import {
  boundOutputRepairRecord,
  compactDeficiencyRecord,
} from "./output-repair";
import { notifyOutputRepairChanged } from "@/lib/runs/peek-wake";

type ActionResumeIdentity = Readonly<{
  version: 1;
  sourceCommandId: string;
  sourceAssignmentId: string;
  assignmentId: string;
  promptOrdinal: number;
  resumeSessionId: string;
}>;

export type FlowPermissionResultResume = ActionResumeIdentity &
  Readonly<{
    kind: "permission_result";
    hitlRequestId: string;
    sourceRequestId: string;
    optionId: string;
    inputCommandId: string;
    checkpointCommandId: string;
    sourceIncarnationId: string;
  }>;

export type FlowPermissionContinueResume = Omit<
  FlowPermissionResultResume,
  "kind"
> &
  Readonly<{ kind: "permission_continue" }>;

// ADR-183: the ACP handle of a node parked by a `node_interrupt` — an operator's
// or the execution host's (outbox pressure). `promptOrdinal` is the NEXT turn:
// the park advances the attempt past the interrupted prompt, and a resume that
// mints a new assignment rebinds `assignmentId` to it.
export type FlowInterruptResume = ActionResumeIdentity &
  Readonly<{
    kind: "interrupt";
    cause: "operator" | "host_pressure";
  }>;

/** An assignment question parks this same attempt; its exact human/input/checkpoint receipt is bound by the ordinary idle claim. */
export type FlowClarificationResume = ActionResumeIdentity &
  Readonly<{
    kind: "clarification";
    questionId: string;
    sourceIncarnationId: string;
    answer: Readonly<{
      inputRevision: number;
      inputSha256: string;
      receiptSha256: string;
      checkpointCommandId: string;
    }> | null;
  }>;

/** ADR-252: bounded same-attempt corrective turn queued after post-action validation. */
export type FlowOutputRepairResume = ActionResumeIdentity &
  Readonly<{
    kind: "output_repair";
    round: number;
    sourceIncarnationId: string;
    promptSha256: string;
    fallbackPromptSha256?: string;
    onSessionUnavailable: OutputRepairSessionUnavailablePolicy;
    workspacePreserved: true;
    dispatchMode: OutputRepairDispatchMode;
  }>;

export type FlowActionResume =
  | (ActionResumeIdentity &
      Readonly<{
        kind: "node_question";
        questionId: string;
        checkpointCommandId: string;
        sourceIncarnationId: string;
      }>)
  | FlowClarificationResume
  | FlowPermissionResultResume
  | FlowPermissionContinueResume
  | FlowInterruptResume
  | FlowOutputRepairResume
  | (ActionResumeIdentity &
      (
        | Readonly<{
            kind: "orchestrator";
            permissionResult?: FlowPermissionResultResume;
          }>
        | Readonly<{
            kind: "permission";
            hitlRequestId: string;
            sourceRequestId: string;
            optionId: string;
          }>
      ));

/** Advance only inside the normal, capacity-checked WaitingOnChildren claim.
 * A process restart reads this authorization; it cannot create one. A spawn
 * rollback without a prompt retains the same turn number on its next claim.
 */
export async function authorizeOrchestratorActionResume(
  tx: Db,
  assignment: ExecutionAssignment,
): Promise<void> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, assignment.runId));

  if (run?.runKind !== "flow" || !run.currentStepId) return;
  const [attempt] = await tx
    .select()
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, run.id),
        eq(nodeAttempts.nodeId, run.currentStepId),
      ),
    )
    .orderBy(desc(nodeAttempts.attempt))
    .limit(1)
    .for("update");

  if (attempt?.nodeType !== "orchestrator") return;
  const [currentPrompt] = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, run.id),
        inArray(executionCommands.logicalOperationKey, [
          `flow_node_attempt:node:${attempt.id}:${attempt.actionPromptOrdinal}`,
          `flow_node_attempt:permission_resume:${attempt.id}:${attempt.actionPromptOrdinal}`,
        ]),
      ),
    );
  const pendingResume =
    !attempt.actionCompletion &&
    !currentPrompt &&
    attempt.actionResume?.kind === "orchestrator"
      ? attempt.actionResume
      : null;
  const permissionResult =
    attempt.actionResume?.kind === "permission_result"
      ? attempt.actionResume
      : pendingResume?.permissionResult;
  const sourceCommandId =
    attempt.actionCompletion?.commandId ?? pendingResume?.sourceCommandId;

  // Pre-owner rows retain their existing resume path until S2.12 drain.
  if (!sourceCommandId && !currentPrompt && !attempt.actionResume) return;
  if (!sourceCommandId)
    throw new PromptOwnerInvariantError("orchestrator_resume_source_missing");
  const [source] = await tx
    .select({ command: executionCommands, assignment: executionAssignments })
    .from(executionCommands)
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, executionCommands.executionAssignmentId),
    )
    .where(eq(executionCommands.id, sourceCommandId));
  const ref = source?.command.ownerRef;
  const resumeSessionId =
    attempt.actionCompletion?.result.acpSessionId ??
    pendingResume?.resumeSessionId;
  const [previousAssignment] = attempt.executionAssignmentId
    ? await tx
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.id, attempt.executionAssignmentId))
    : [];

  const parkedAssignmentId =
    permissionResult?.assignmentId ?? source?.assignment.id;
  const [parkedAssignment] = parkedAssignmentId
    ? await tx
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.id, parkedAssignmentId))
    : [];

  if (
    run.status !== "Running" ||
    run.executionAssignmentId !== assignment.id ||
    assignment.state !== "active" ||
    assignment.placementReason !== "wait_resume" ||
    attempt.status !== "NeedsInput" ||
    attempt.finishContinuation !== null ||
    !source ||
    source.command.runId !== run.id ||
    source.command.kind !== "session.prompt" ||
    source.command.ownerKind !== "flow_node_attempt" ||
    !ref ||
    !("nodeAttemptId" in ref) ||
    (ref.variant !== "node" && ref.variant !== "permission_resume") ||
    ref.nodeAttemptId !== attempt.id ||
    ref.runId !== run.id ||
    ref.assignmentId !== source.assignment.id ||
    ref.assignmentEpoch !== source.assignment.epoch ||
    source.command.assignmentEpoch !== source.assignment.epoch ||
    source.command.executionHostId !== assignment.executionHostId ||
    source.command.state !== "succeeded" ||
    (!permissionResult && source.command.applicationState !== "applied") ||
    (attempt.actionCompletion !== null &&
      (!attempt.actionCompletion.result.ok ||
        attempt.actionCompletion.promptOrdinal !== ref.promptOrdinal)) ||
    source.assignment.runId !== run.id ||
    source.assignment.state !== "released" ||
    source.assignment.executionHostId !== assignment.executionHostId ||
    source.assignment.epoch >= assignment.epoch ||
    !parkedAssignment ||
    parkedAssignment.runId !== run.id ||
    parkedAssignment.executionHostId !== assignment.executionHostId ||
    parkedAssignment.state !== "released" ||
    parkedAssignment.releasedReason !== "waiting_on_children" ||
    parkedAssignment.epoch >= assignment.epoch ||
    (!pendingResume &&
      (ref.promptOrdinal !== attempt.actionPromptOrdinal ||
        parkedAssignment.id !== attempt.executionAssignmentId)) ||
    (pendingResume &&
      (pendingResume.assignmentId !== attempt.executionAssignmentId ||
        pendingResume.sourceAssignmentId !== source.assignment.id ||
        pendingResume.promptOrdinal !== attempt.actionPromptOrdinal ||
        pendingResume.promptOrdinal !== ref.promptOrdinal + 1 ||
        previousAssignment?.runId !== run.id ||
        previousAssignment.executionHostId !== assignment.executionHostId ||
        previousAssignment.epoch <= parkedAssignment.epoch ||
        previousAssignment.epoch >= assignment.epoch ||
        previousAssignment.state !== "released" ||
        previousAssignment.releasedReason !== "wait_resume_rollback")) ||
    !resumeSessionId
  )
    throw new PromptOwnerInvariantError("orchestrator_resume_generation");
  if (permissionResult) {
    if (
      permissionResult.resumeSessionId !== resumeSessionId ||
      permissionResult.promptOrdinal !== ref.promptOrdinal
    )
      throw new PromptOwnerInvariantError(
        "orchestrator_resume_handoff_generation",
      );
    await assertPermissionHandoffSource(tx, {
      command: source.command,
      resume: permissionResult,
      assignment: parkedAssignment,
    });
  }
  const promptOrdinal =
    pendingResume?.promptOrdinal ?? attempt.actionPromptOrdinal + 1;

  await tx
    .update(nodeAttempts)
    .set({
      executionAssignmentId: assignment.id,
      actionPromptOrdinal: promptOrdinal,
      actionCompletion: null,
      actionResume: {
        version: 1,
        kind: "orchestrator",
        sourceCommandId,
        sourceAssignmentId: source.assignment.id,
        assignmentId: assignment.id,
        promptOrdinal,
        resumeSessionId,
        ...(permissionResult ? { permissionResult } : {}),
      },
    })
    .where(eq(nodeAttempts.id, attempt.id));
}

const log = pino({
  name: "flow-action-resume",
  level: process.env.LOG_LEVEL ?? "info",
});

/** ADR-183 N11: an answered `node_interrupt` resumes its parked attempt under
 * the generation THIS claim minted — the park's generation was released when
 * the run went idle, and prompt admission binds to the attempt's assignment.
 * Rebinds the attempt and its resume handle in one statement (the handle's
 * CHECK pins `assignmentId = execution_assignment_id`). A no-op for every
 * other resume: the newest HITL row must be this answered interrupt, so a
 * permission raised after it keeps its own authorization.
 */
export async function authorizeNodeInterruptResume(
  tx: Db,
  assignment: ExecutionAssignment,
): Promise<void> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, assignment.runId));

  if (run?.runKind !== "flow" || !run.currentStepId) return;
  const [attempt] = await tx
    .select()
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, run.id),
        eq(nodeAttempts.nodeId, run.currentStepId),
      ),
    )
    .orderBy(desc(nodeAttempts.attempt))
    .limit(1)
    .for("update");

  if (
    !attempt ||
    attempt.status !== "NeedsInput" ||
    attempt.actionCompletion !== null ||
    attempt.executionAssignmentId === assignment.id
  )
    return;
  const [latest] = await tx
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.runId, run.id))
    .orderBy(desc(hitlRequests.createdAt))
    .limit(1);
  const response = latest?.response as { optionId?: unknown } | null;

  if (
    latest?.kind !== "node_interrupt" ||
    latest.stepId !== attempt.nodeId ||
    latest.respondedAt === null ||
    response?.optionId !== "resume" ||
    latest.createdAt < attempt.startedAt
  )
    return;
  await tx
    .update(nodeAttempts)
    .set({
      executionAssignmentId: assignment.id,
      ...(attempt.actionResume?.kind === "interrupt"
        ? {
            actionResume: {
              ...attempt.actionResume,
              assignmentId: assignment.id,
            },
          }
        : {}),
    })
    .where(eq(nodeAttempts.id, attempt.id));
  log.info(
    {
      runId: run.id,
      nodeAttemptId: attempt.id,
      hitlRequestId: latest.id,
      assignmentId: assignment.id,
      resumeHandle: attempt.actionResume?.kind === "interrupt",
    },
    "interrupt-resume-authorized",
  );
}

export interface AuthorizeOutputRepairInput {
  runId: string;
  assignmentId: string;
  nodeAttemptId: string;
  expectedPromptOrdinal: number;
  expectedUsedTurns: number;
  maxTurns: number;
  sourceCommandId: string;
  sourceAssignmentId?: string;
  sourceIncarnationId: string;
  resumeSessionId: string;
  hasLiveHostSession: boolean;
  adapterSupportsResume: boolean;
  contextExhausted?: boolean;
  onSessionUnavailable: OutputRepairSessionUnavailablePolicy;
  originalFailure: OutputRepairFailureSummary;
  deficiencies: readonly OutputRepairDeficiencyRecord[];
  verifiedArtifacts?: readonly OutputRepairVerifiedArtifact[];
  truncated?: boolean;
  pendingPrompt: OutputRepairPendingPrompt;
  driverClaim?: FlowDriverClaim;
  now?: Date;
}

export type AuthorizeOutputRepairOutcome =
  | {
      outcome: "authorized";
      promptOrdinal: number;
      round: number;
      dispatchMode: OutputRepairDispatchMode;
      actionResume: FlowOutputRepairResume;
      outputRepair: NodeAttemptOutputRepair;
      hostSessionId: string | null;
    }
  | { outcome: "already_advanced" }
  | { outcome: "exhausted" }
  | { outcome: "session_unavailable" }
  | {
      outcome: "stopped";
      reason: "cancelled" | "budget_breached" | "run_not_running";
    };

/**
 * ADR-252: atomically authorizes the next same-attempt output repair round.
 *
 * Lock order (plan §5.1):
 *   runs (FOR NO KEY UPDATE) → execution_assignments (FOR NO KEY UPDATE) →
 *   run_sessions / run_session_incarnations → node_attempts (FOR UPDATE) →
 *   execution_commands.
 */
export async function authorizeOutputRepair(
  tx: Db,
  input: AuthorizeOutputRepairInput,
): Promise<AuthorizeOutputRepairOutcome> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, input.runId))
    .for("no key update")
    .limit(1);

  if (!run || run.status !== "Running") {
    return { outcome: "stopped", reason: "run_not_running" };
  }
  if (run.companyCancellationIntent !== null) {
    log.warn(
      { runId: run.id, nodeAttemptId: input.nodeAttemptId, reasonCode: "company_cancellation_intent" },
      "output repair refused — company cancellation pending",
    );

    return { outcome: "stopped", reason: "cancelled" };
  }

  const [assignment] = await tx
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, input.assignmentId),
        eq(executionAssignments.runId, run.id),
      ),
    )
    .for("no key update")
    .limit(1);

  if (
    !assignment ||
    assignment.state !== "active" ||
    run.executionAssignmentId !== assignment.id
  ) {
    return { outcome: "already_advanced" };
  }
  if (
    assignment.addressedStopRequestedAt !== null ||
    (await hasAddressedStop(tx, run.id, assignment.id))
  ) {
    log.warn(
      {
        runId: run.id,
        nodeAttemptId: input.nodeAttemptId,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        reasonCode: "addressed_stop_requested",
      },
      "output repair refused — addressed stop requested",
    );

    return { outcome: "stopped", reason: "cancelled" };
  }
  if ((await currentBudgetTermination(tx, run)) !== null) {
    log.warn(
      {
        runId: run.id,
        nodeAttemptId: input.nodeAttemptId,
        reasonCode: "budget_termination_active",
      },
      "output repair refused — budget termination active",
    );

    return { outcome: "stopped", reason: "budget_breached" };
  }

  const [sourceBinding] = await tx
    .select({
      incarnation: runSessionIncarnations,
      session: runSessions,
    })
    .from(runSessionIncarnations)
    .innerJoin(
      runSessions,
      eq(runSessions.id, runSessionIncarnations.runSessionId),
    )
    .where(
      and(
        eq(runSessionIncarnations.id, input.sourceIncarnationId),
        eq(runSessionIncarnations.runId, run.id),
      ),
    )
    .for("share")
    .limit(1);

  const [attempt] = await tx
    .select()
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.id, input.nodeAttemptId),
        eq(nodeAttempts.runId, run.id),
      ),
    )
    .for("update")
    .limit(1);

  if (
    !attempt ||
    attempt.status !== "Running" ||
    attempt.executionAssignmentId !== assignment.id ||
    attempt.actionPromptOrdinal !== input.expectedPromptOrdinal
  ) {
    log.debug(
      {
        runId: run.id,
        nodeAttemptId: input.nodeAttemptId,
        expectedPromptOrdinal: input.expectedPromptOrdinal,
        actualPromptOrdinal: attempt?.actionPromptOrdinal ?? null,
        status: attempt?.status ?? null,
      },
      "output repair authorization skipped — already_advanced",
    );

    return { outcome: "already_advanced" };
  }

  const existingRepair = attempt.outputRepair;
  const usedTurns = existingRepair?.usedTurns ?? 0;

  if (usedTurns !== input.expectedUsedTurns) {
    log.debug(
      {
        runId: run.id,
        nodeId: attempt.nodeId,
        nodeAttemptId: attempt.id,
        expectedUsedTurns: input.expectedUsedTurns,
        actualUsedTurns: usedTurns,
      },
      "output repair authorization skipped — usedTurns already_advanced",
    );

    return { outcome: "already_advanced" };
  }
  if (usedTurns >= input.maxTurns) {
    return { outcome: "exhausted" };
  }

  const nextOrdinal = attempt.actionPromptOrdinal + 1;
  const nextRound = usedTurns + 1;

  // Verify no prompt command already occupies nextOrdinal.
  const [existingNextCmd] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, run.id),
        eq(
          executionCommands.logicalOperationKey,
          `flow_node_attempt:node:${attempt.id}:${nextOrdinal}`,
        ),
      ),
    )
    .limit(1);

  if (existingNextCmd) {
    return { outcome: "already_advanced" };
  }

  const resumeSessionId =
    sourceBinding?.incarnation.acpSessionId ?? input.resumeSessionId ?? "";
  const liveAdmissible =
    input.hasLiveHostSession &&
    sourceBinding !== undefined &&
    sourceBinding.incarnation.executionAssignmentId === assignment.id &&
    (ADMISSIBLE_PROMPT_INCARNATION_STATES as readonly string[]).includes(
      sourceBinding.incarnation.state,
    );

  let dispatchMode: OutputRepairDispatchMode;

  if (liveAdmissible) {
    dispatchMode = "live_reuse";
  } else if (
    resumeSessionId.length > 0 &&
    !input.contextExhausted &&
    input.adapterSupportsResume
  ) {
    dispatchMode = "session_resume";
  } else if (
    input.onSessionUnavailable === "new_session" &&
    input.pendingPrompt.fallbackSha256
  ) {
    dispatchMode = "fresh_fallback";
    log.warn(
      {
        runId: run.id,
        nodeId: attempt.nodeId,
        nodeAttemptId: attempt.id,
        round: nextRound,
        reasonCode: "fresh_fallback",
      },
      "output repair starting fresh_fallback session",
    );
  } else {
    return { outcome: "session_unavailable" };
  }

  const nowIso = (input.now ?? new Date()).toISOString();
  const actionResume: FlowOutputRepairResume = {
    version: 1,
    kind: "output_repair",
    sourceCommandId: input.sourceCommandId,
    sourceAssignmentId: input.sourceAssignmentId ?? assignment.id,
    assignmentId: assignment.id,
    promptOrdinal: nextOrdinal,
    resumeSessionId,
    round: nextRound,
    sourceIncarnationId: input.sourceIncarnationId,
    promptSha256: input.pendingPrompt.deltaSha256,
    ...(input.pendingPrompt.fallbackSha256
      ? { fallbackPromptSha256: input.pendingPrompt.fallbackSha256 }
      : {}),
    onSessionUnavailable: input.onSessionUnavailable,
    workspacePreserved: true,
    dispatchMode,
  };

  const compactDeficiencies = input.deficiencies
    .slice(0, 25)
    .map((d) => compactDeficiencyRecord(d));
  const effectivePromptText =
    dispatchMode === "fresh_fallback" && input.pendingPrompt.fallbackText
      ? input.pendingPrompt.fallbackText
      : input.pendingPrompt.deltaText;
  const effectivePromptSha256 =
    dispatchMode === "fresh_fallback" && input.pendingPrompt.fallbackSha256
      ? input.pendingPrompt.fallbackSha256
      : input.pendingPrompt.deltaSha256;
  const roundEntry: OutputRepairRound = {
    round: nextRound,
    promptOrdinal: nextOrdinal,
    promptSha256: effectivePromptSha256,
    promptBytes: Buffer.byteLength(effectivePromptText, "utf8"),
    sessionMode: dispatchMode,
    workspacePreserved: true,
    authorizedAt: nowIso,
    deficiencies: compactDeficiencies,
    ...(input.verifiedArtifacts !== undefined
      ? { verifiedArtifacts: [...input.verifiedArtifacts] }
      : {}),
    ...(input.truncated ? { truncated: true } : {}),
  };

  const outputRepair: NodeAttemptOutputRepair = boundOutputRepairRecord({
    schemaVersion: 1,
    status: "pending",
    maxTurns: input.maxTurns,
    usedTurns: nextRound,
    originalFailure: existingRepair?.originalFailure ?? {
      ...input.originalFailure,
      deficiencies: input.originalFailure.deficiencies
        .slice(0, 25)
        .map((d) => compactDeficiencyRecord(d)),
    },
    rounds: [...(existingRepair?.rounds ?? []), roundEntry],
  });

  const prevSnapshot = attempt.outputRepairSnapshot;
  const outputRepairSnapshot: NodeAttemptOutputRepairSnapshot = {
    schemaVersion: 1,
    validStructuredOutput: prevSnapshot?.validStructuredOutput ?? null,
    workspaceFileBaseline: prevSnapshot?.workspaceFileBaseline ?? null,
    pendingPrompt: input.pendingPrompt,
    pendingVerification: prevSnapshot?.pendingVerification ?? null,
  };

  if (input.driverClaim) {
    await assertFlowDriverCommit(tx, input.driverClaim);
  }

  const updated = await tx
    .update(nodeAttempts)
    .set({
      actionPromptOrdinal: nextOrdinal,
      actionCompletion: null,
      actionResume,
      outputRepair,
      outputRepairSnapshot,
    })
    .where(
      and(
        eq(nodeAttempts.id, attempt.id),
        eq(nodeAttempts.actionPromptOrdinal, input.expectedPromptOrdinal),
        eq(nodeAttempts.status, "Running"),
      ),
    )
    .returning({ id: nodeAttempts.id });

  if (updated.length === 0) {
    return { outcome: "already_advanced" };
  }

  await notifyOutputRepairChanged(tx, run.id);

  log.info(
    {
      runId: run.id,
      nodeId: attempt.nodeId,
      nodeAttemptId: attempt.id,
      attempt: attempt.attempt,
      promptOrdinal: nextOrdinal,
      round: nextRound,
      maxTurns: input.maxTurns,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      dispatchMode,
    },
    "output_repair.authorized",
  );

  return {
    outcome: "authorized",
    promptOrdinal: nextOrdinal,
    round: nextRound,
    dispatchMode,
    actionResume,
    outputRepair,
    hostSessionId: sourceBinding?.incarnation.hostSessionId ?? null,
  };
}

export function isProvedPreAcceptSessionLoss(command: {
  state: string;
  acceptedAt: Date | null;
  transportState: string;
  lastError: unknown;
}): boolean {
  if (command.state !== "failed" || command.acceptedAt !== null) return false;
  const errObj =
    command.lastError && typeof command.lastError === "object"
      ? (command.lastError as {
          message?: unknown;
          details?: { reason?: unknown; transport?: unknown; httpStatus?: unknown };
        })
      : null;
  const isAcknowledgedOrNotSent =
    command.transportState === "acknowledged" ||
    errObj?.details?.transport === "not_sent";

  if (!isAcknowledgedOrNotSent) return false;
  const reason = String(errObj?.details?.reason ?? "");
  const message = String(errObj?.message ?? "");

  return (
    errObj?.details?.httpStatus === 404 ||
    /session_not_found|session_exited|session not found/i.test(
      `${reason} ${message}`,
    )
  );
}

/**
 * ADR-252: advances `action_prompt_ordinal` (when an earlier command occupied
 * it) and switches `dispatchMode` after a proved pre-accept Tier 1 rejection or
 * a Tier 2 `CHECKPOINT` refusal, without incrementing `output_repair.usedTurns`.
 * Never promotes an accepted or `unknown` prompt outcome.
 */
export async function promoteRepairOrdinalOnPreAcceptSessionLoss(
  tx: Db,
  input: {
    runId: string;
    assignmentId: string;
    nodeAttemptId: string;
    expectedPromptOrdinal: number;
    nextDispatchMode: "session_resume" | "fresh_fallback";
    advanceOrdinal: boolean;
    driverClaim?: FlowDriverClaim;
  },
): Promise<
  | {
      outcome: "promoted";
      promptOrdinal: number;
      dispatchMode: "session_resume" | "fresh_fallback";
      actionResume: FlowOutputRepairResume;
    }
  | { outcome: "already_advanced" }
  | { outcome: "not_promotable"; reason: string }
> {
  const [run] = await tx
    .select({
      id: runs.id,
      status: runs.status,
      executionAssignmentId: runs.executionAssignmentId,
      companyCancellationIntent: runs.companyCancellationIntent,
    })
    .from(runs)
    .where(eq(runs.id, input.runId))
    .for("no key update")
    .limit(1);

  if (!run || run.status !== "Running" || run.executionAssignmentId !== input.assignmentId) {
    return { outcome: "already_advanced" };
  }
  if (run.companyCancellationIntent !== null) {
    return { outcome: "not_promotable", reason: "cancelled" };
  }

  const [assignment] = await tx
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.id, input.assignmentId),
        eq(executionAssignments.runId, run.id),
      ),
    )
    .for("no key update")
    .limit(1);

  if (!assignment || assignment.state !== "active") {
    return { outcome: "already_advanced" };
  }
  if (
    assignment.addressedStopRequestedAt !== null ||
    (await hasAddressedStop(tx, run.id, assignment.id))
  ) {
    return { outcome: "not_promotable", reason: "cancelled" };
  }

  const [attempt] = await tx
    .select()
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.id, input.nodeAttemptId),
        eq(nodeAttempts.runId, run.id),
      ),
    )
    .for("update")
    .limit(1);

  if (
    !attempt ||
    attempt.status !== "Running" ||
    attempt.executionAssignmentId !== assignment.id ||
    attempt.actionPromptOrdinal !== input.expectedPromptOrdinal ||
    attempt.actionResume?.kind !== "output_repair" ||
    attempt.outputRepair === null
  ) {
    return { outcome: "already_advanced" };
  }

  const resume = attempt.actionResume;

  if (
    input.nextDispatchMode === "fresh_fallback" &&
    (resume.onSessionUnavailable !== "new_session" || !resume.fallbackPromptSha256)
  ) {
    return { outcome: "not_promotable", reason: "fresh_fallback_disallowed" };
  }

  const [priorCommand] = await tx
    .select()
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.runId, run.id),
        eq(
          executionCommands.logicalOperationKey,
          `flow_node_attempt:node:${attempt.id}:${input.expectedPromptOrdinal}`,
        ),
      ),
    )
    .limit(1);

  if (priorCommand && !isProvedPreAcceptSessionLoss(priorCommand)) {
    return { outcome: "not_promotable", reason: "accepted_or_unknown" };
  }
  if (
    attempt.actionCompletion !== null &&
    !(
      priorCommand !== undefined &&
      attempt.actionCompletion.commandId === priorCommand.id &&
      attempt.actionCompletion.result.ok === false
    )
  ) {
    return { outcome: "already_advanced" };
  }

  const shouldAdvance = Boolean(priorCommand) || input.advanceOrdinal;
  const nextOrdinal = shouldAdvance
    ? attempt.actionPromptOrdinal + 1
    : attempt.actionPromptOrdinal;
  const nextResume: FlowOutputRepairResume = {
    ...resume,
    promptOrdinal: nextOrdinal,
    dispatchMode: input.nextDispatchMode,
  };
  const fallbackText = attempt.outputRepairSnapshot?.pendingPrompt?.fallbackText;
  const rounds = attempt.outputRepair.rounds.map((r, idx) =>
    idx === attempt.outputRepair!.rounds.length - 1
      ? {
          ...r,
          promptOrdinal: nextOrdinal,
          sessionMode: input.nextDispatchMode,
          ...(input.nextDispatchMode === "fresh_fallback" &&
          resume.fallbackPromptSha256
            ? {
                promptSha256: resume.fallbackPromptSha256,
                ...(fallbackText !== undefined
                  ? { promptBytes: Buffer.byteLength(fallbackText, "utf8") }
                  : {}),
              }
            : {}),
        }
      : r,
  );
  const nextRepair: NodeAttemptOutputRepair = boundOutputRepairRecord({
    ...attempt.outputRepair,
    rounds,
  });

  if (input.driverClaim) {
    await assertFlowDriverCommit(tx, input.driverClaim);
  }

  await tx
    .update(nodeAttempts)
    .set({
      actionPromptOrdinal: nextOrdinal,
      actionCompletion: null,
      actionResume: nextResume,
      outputRepair: nextRepair,
    })
    .where(eq(nodeAttempts.id, attempt.id));

  await notifyOutputRepairChanged(tx, run.id);

  log.info(
    {
      runId: run.id,
      nodeId: attempt.nodeId,
      nodeAttemptId: attempt.id,
      attempt: attempt.attempt,
      promptOrdinal: nextOrdinal,
      round: resume.round,
      maxTurns: nextRepair.maxTurns,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      dispatchMode: input.nextDispatchMode,
    },
    "output_repair.ordinal_promoted",
  );

  return {
    outcome: "promoted",
    promptOrdinal: nextOrdinal,
    dispatchMode: input.nextDispatchMode,
    actionResume: nextResume,
  };
}
