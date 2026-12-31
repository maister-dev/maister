import "server-only";

import type { UnsupportedAcpMessage } from "../../../../runtime/unsupported-acp-message";
import type { DomainEventActor } from "@/lib/domain-events/outbox";
import type { RunReviewCause } from "@/lib/domain-events/taxonomy";
import type { Db } from "@/lib/execution-host/db";
import type { Run } from "@/lib/db/schema";
import type { ResultStatus, RunResultContract } from "@/lib/run-results/types";
import type {
  OperationalCleanup,
  OperationalTerminal,
} from "@/lib/run-results/operational-types";
import type { PreparedFinalizationEvidence } from "./context-and-evidence";
import type {
  AgentFinalizationApplication,
  AgentFinalizeOptions,
  AgentTerminalOutcome,
  FinalizationContext,
} from "./types";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import pino from "pino";

import { quarantineAgentInTx } from "../dirty-watchdog";
import { revokeAgentRunTokensForRun } from "../tokens";
import {
  CLOSES_MESSAGE_TURNS,
  supersedeUndispatchedMessageTurns,
} from "../turns";
import {
  assertAddressedStopBindingsQuiescent,
  assertAgentCancellationBindingsQuiescent,
  assertAgentSessionBindingsQuiescent,
  lockUndispatchedAgentAssignment,
} from "../execution-quiescence";
import {
  findAgentContinuationIncident,
  hasAgentContinuationSettlement,
} from "../continuation-episode";
import { applyAgentTerminalIncidents } from "@/lib/runs/agent-incidents";
import { parseOperationalResult } from "@/lib/run-results/operational-schema";
import { validateOperationalEvidenceReferences } from "@/lib/run-results/operational-evidence";
import { validateAgentTaskEvidenceReferences } from "@/lib/run-results/agent-task-evidence";
import { closedAnswerResponse } from "@/lib/hitl-closed-answer";
import {
  actorIdentities,
  agentContinuationEpisodes,
  agentPreparationOperations,
  agentTurns,
  executionAssignments,
  executionCommands,
  hitlRequests,
  runs,
  taskClarifications,
  workspaces,
} from "@/lib/db/schema";
import {
  cancelActiveAssignmentsForRun,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { agentPauseEnvelopeSchema, releasedQuestionCheckpoint } from "@/lib/execution-host/agent-pause-source";
import {
  emitDomainEvent,
  runDomainEventScope,
} from "@/lib/domain-events/outbox";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { engineArtifactManifest } from "@/lib/run-results/artifact-manifest";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { validateFindingsReferences } from "@/lib/run-results/findings-references";
import {
  publishRunResult,
  recordInvalidRunResult,
} from "@/lib/run-results/ledger";
import { gcAgeDays } from "@/lib/instance-config";
import { MaisterError } from "@/lib/errors";
import { operationalTerminalDecision } from "@/lib/agents/operational-completion";
import { initialResourceCleanup } from "@/lib/agents/resource-cleanup";
import { operationalResourceKind } from "@/lib/agents/operational-context";
import {
  assertAgentPreparationFailureOwner,
  preparationFenced,
} from "@/lib/agents/preparation-ownership";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { settleSourceQuestionContinuations } from "@/lib/services/hitl/assigned-question-state";

import {
  finalizationProvenance,
  loadFinalizationContext,
} from "./context-and-evidence";
import {
  agentTerminalCause,
  DOMAIN_KIND_BY_OUTCOME,
  WEBHOOK_TYPE_BY_STATUS,
} from "./types";

const log = pino({
  name: "agent-finalization",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function applyAgentFinalizationInTx(args: {
  tx: Db;
  runId: string;
  outcome: AgentTerminalOutcome;
  opts: AgentFinalizeOptions;
  sourceStatuses: Run["status"][];
  failureEvidence?: { failurePhase: "before_dispatch" };
  original: FinalizationContext;
  provenance: string;
  evidence: PreparedFinalizationEvidence;
  unsupportedAcpMessage?: UnsupportedAcpMessage;
}): Promise<AgentFinalizationApplication> {
  const {
    tx,
    runId,
    outcome,
    opts,
    sourceStatuses,
    failureEvidence,
    original,
    provenance,
    evidence,
    unsupportedAcpMessage,
  } = args;
  const preparedRun = original.run;
  const {
    effectiveStatus,
    resultContract,
    resultDecision,
    operationalIntegrity,
    qualificationPublication,
    quarantine,
  } = evidence;

  // Canonical lock order: runs FOR UPDATE -> execution_assignments FOR UPDATE ->
  // agent_continuation_episodes FOR UPDATE -> actor_identities FOR SHARE.
  const [locked] = await tx
    .select({
      id: runs.id,
      status: runs.status,
      assignmentId: runs.executionAssignmentId,
      companyCancellationIntent: runs.companyCancellationIntent,
      budgetState: runs.budgetState,
      executionAssignmentId: runs.executionAssignmentId,
      executionRole: runs.executionRole,
      currentStepId: runs.currentStepId,
      flowDriverToken: runs.flowDriverToken,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");

  const budgetTermination = locked
    ? await currentBudgetTermination(tx, locked)
    : null;

  if (budgetTermination && budgetTermination.id !== opts.budgetTerminationId)
    return { finalized: false };
  if (
    opts.budgetTerminationId &&
    budgetTermination?.id !== opts.budgetTerminationId
  )
    return { finalized: false };
  if (
    locked?.companyCancellationIntent &&
    (outcome !== "Abandoned" || opts.closeAssignments?.kind !== "user")
  )
    return { finalized: false };
  if (!locked || !sourceStatuses.includes(locked.status))
    return { finalized: false };
  if (opts.expectedAssignmentId !== undefined) {
    if (locked.assignmentId !== opts.expectedAssignmentId)
      throw new MaisterError(
        "CONFLICT",
        "The dispatch failure belongs to a superseded assignment",
        {
          details: {
            reason: "assignment_fenced",
            runId,
            assignmentId: opts.expectedAssignmentId,
          },
        },
      );
    if (opts.expectedAssignmentId !== null) {
      const [assignment] = await tx
        .select({ state: executionAssignments.state })
        .from(executionAssignments)
        .where(
          and(
            eq(executionAssignments.id, opts.expectedAssignmentId),
            eq(executionAssignments.runId, runId),
          ),
        )
        .for("update");

      if (!assignment || assignment.state !== "active")
        throw new MaisterError(
          "CONFLICT",
          "The dispatch failure belongs to a released assignment",
          {
            details: {
              reason: "assignment_fenced",
              runId,
              assignmentId: opts.expectedAssignmentId,
            },
          },
        );
    }
  }
  const ownsContinuation = preparedRun.projectId && (
    preparedRun.agentKind === "operational" ||
    (preparedRun.agentKind === "code_delivery" && locked.executionRole === "primary")
  );
  if (
    outcome !== "Abandoned" &&
    !opts.continuationFailure &&
    ownsContinuation &&
    (await hasAgentContinuationSettlement(tx, runId))
  )
    return { finalized: false };
  if (opts.continuationFailure) {
    const [episode] = await tx
      .select()
      .from(agentContinuationEpisodes)
      .where(
        and(
          eq(agentContinuationEpisodes.runId, runId),
          eq(
            agentContinuationEpisodes.logicalKey,
            opts.continuationFailure.logicalKey,
          ),
          eq(
            agentContinuationEpisodes.claimToken,
            opts.continuationFailure.claimToken,
          ),
          eq(agentContinuationEpisodes.state, "settlement"),
          sql`${agentContinuationEpisodes.claimExpiresAt} > clock_timestamp()`,
        ),
      )
      .for("update");

    if (!episode || episode.assignmentId !== locked.assignmentId)
      return { finalized: false };
    const dispatch = episode.failure?.dispatch;

    if (
      (dispatch?.assignmentId === locked.assignmentId
        ? dispatch?.turnId
        : undefined) !== opts.continuationFailure.dispatchTurnId
    )
      return { finalized: false };
    if (episode.preparationId) {
      const [receipt] = await tx
        .select()
        .from(agentPreparationOperations)
        .where(
          and(
            eq(agentPreparationOperations.id, episode.preparationId),
            eq(agentPreparationOperations.phase, "failed"),
          ),
        );

      if (!receipt) return { finalized: false };
      await assertAgentPreparationFailureOwner(tx, receipt);
    }
    if (
      !opts.continuationFailure.dispatchTurnId &&
      !(await lockUndispatchedAgentAssignment(tx, preparedRun))
    )
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Continuation settlement requires an undispatched assignment",
        {
          details: { reason: "agent_execution_quiescence_unproven", runId },
        },
      );
  }
  if (opts.expectedPreparation) {
    if (
      opts.expectedPreparation.operation.runId !== runId ||
      opts.expectedPreparation.operation.assignmentId !== locked.assignmentId
    )
      throw preparationFenced(runId);
    opts.expectedPreparation.assertHeld();
    await assertAgentPreparationFailureOwner(
      tx,
      opts.expectedPreparation.operation,
    );
  }
  if (
    preparedRun.agentKind === "operational" &&
    preparedRun.operationalTerminal
  )
    throw new MaisterError(
      "PRECONDITION",
      "Operational terminal evidence is inconsistent with the active Run status; diagnose the original application",
      { details: { reason: "agent_terminal_status_inconsistent", runId } },
    );
  if (preparedRun.agentKind === "operational" && !failureEvidence) {
    if (opts.undispatchedCancellation) {
      if (
        outcome !== "Abandoned" ||
        !(await lockUndispatchedAgentAssignment(tx, preparedRun))
      )
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The current assignment admitted execution before cancellation",
          {
            details: { reason: "agent_execution_quiescence_unproven", runId },
          },
        );
    } else if (outcome === "Abandoned" && opts.reason === "operator")
      await assertAddressedStopBindingsQuiescent(tx, preparedRun);
    else if (outcome === "Abandoned" || opts.budgetTerminationId)
      await assertAgentCancellationBindingsQuiescent(tx, preparedRun);
    else
      await assertAgentSessionBindingsQuiescent(
        tx,
        preparedRun,
        opts.applicationCommandId,
      );
  }
  const current = await loadFinalizationContext(tx, runId);

  if (finalizationProvenance(current) !== provenance)
    throw new MaisterError(
      "CONFLICT",
      "agent finalization provenance changed after preparation",
      {
        details: { reason: "agent_finalization_provenance_changed", runId },
      },
    );
  const pendingHumanAskRows = await tx
    .select({
      id: hitlRequests.id,
      version: hitlRequests.assignedQuestionVersion,
      schema: hitlRequests.schema,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        eq(hitlRequests.kind, "agent_question"),
        eq(hitlRequests.activationState, "pending_termination"),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .limit(1);

  const pending = pendingHumanAskRows[0];
  if (pending) {
    const source = agentPauseEnvelopeSchema.safeParse(pending.schema);
    const canRetire =
      outcome === "Abandoned" && locked.status === "NeedsInputIdle" &&
      locked.executionRole === "primary" && pending.version !== null &&
      source.success && source.data.kind === "agent_question" &&
      source.data.agentPrompt.assignmentId === locked.executionAssignmentId &&
      await releasedQuestionCheckpoint(tx, runId, locked.executionAssignmentId, source.data.supervisorSessionId);
    log.info(
      {
        runId,
        outcome,
        hitlRequestId: pending.id,
        canRetire: Boolean(canRetire),
      },
      "[FIX:V19] checked pending question checkpoint before finalization",
    );

    if (!canRetire) return { finalized: false };
  }

  // ADR-256 (T18): block late exit/finalization on an assigned primary run that
  // is parking or parked in NeedsInput/NeedsInputIdle for an assigned human
  // question checkpoint (only explicit operator Abandon, continuation
  // settlement, or budget stop may terminate it).
  if (
    preparedRun.executionRole === "primary" &&
    outcome !== "Abandoned" &&
    !opts.continuationFailure &&
    !opts.budgetTerminationId &&
    (locked.status === "NeedsInput" || locked.status === "NeedsInputIdle")
  ) {
    const parkedAssignedQuestion = await tx
      .select({ id: hitlRequests.id })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, runId),
          eq(hitlRequests.kind, "agent_question"),
          isNotNull(hitlRequests.assignedQuestionVersion),
          isNull(hitlRequests.supersededAt),
          inArray(hitlRequests.activationState, [
            "pending_termination",
            "active",
          ]),
        ),
      )
      .limit(1);

    if (parkedAssignedQuestion[0]) {
      log.info(
        {
          runId,
          outcome,
          status: locked.status,
          hitlRequestId: parkedAssignedQuestion[0].id,
        },
        "agent finalization deferred to parked assigned-question checkpoint",
      );

      return { finalized: false };
    }
  }

  const operationalEvidenceDecision =
    await validateOperationalEvidenceReferences(
      tx,
      runId,
      resultContract,
      resultDecision,
    );
  const evidenceDecision = await validateAgentTaskEvidenceReferences(
    tx,
    runId,
    resultContract,
    operationalEvidenceDecision,
  );
  const referenceDecision = usesStructuredKnowledgeContext({
    resultContract,
    knowledgeAccess: current?.run.knowledgeAccess,
  })
    ? await validateFindingsReferences(
        tx,
        runId,
        resultContract,
        evidenceDecision,
      )
    : evidenceDecision;
  const operationalContract =
    resultContract?.kind === "agent_operational"
      ? resultContract.contractName
      : undefined;
  const publicationDecision = operationalIntegrity
    ? operationalTerminalDecision({
        requested: outcome,
        result: referenceDecision,
        integrity: operationalIntegrity,
        contract: operationalContract,
      })
    : null;
  const publication = await qualificationPublication(
    tx,
    publicationDecision?.successful ?? false,
    referenceDecision.kind === "valid" && operationalContract
      ? (parseOperationalResult(referenceDecision.value, operationalContract)
          ?.references ?? [])
      : [],
  );
  const terminalDecision =
    publication.reason && publicationDecision?.successful
      ? {
          ...publicationDecision,
          status: "Failed" as const,
          successful: false,
          effectiveOutcome: "blocked" as const,
          cause: publication.reason,
          reasonCodes: [
            ...publicationDecision.reasonCodes,
            publication.reason,
          ],
        }
      : publicationDecision;
  const terminalStatus =
    terminalDecision?.status ??
    (referenceDecision.kind === "invalid" ? "Failed" : effectiveStatus);
  const endedAt = new Date();
  const terminalTransitionId = randomUUID();

  let resultStatus: ResultStatus | null = null;
  let resultRevision: number | null = null;

  if (referenceDecision.kind === "valid") {
    const published = await publishRunResult(tx, {
      runId,
      value: referenceDecision.value,
      valueBytes: referenceDecision.valueBytes,
      contract: resultContract as RunResultContract,
      producerKind: "agent_session",
      producerRef: "session:default",
      artifactManifest: await engineArtifactManifest(tx, runId),
    });

    resultRevision = published.revision;
    resultStatus =
      terminalDecision && !terminalDecision.successful
        ? "unavailable"
        : "valid";
  } else if (referenceDecision.kind === "invalid") {
    const invalid = await recordInvalidRunResult(tx, {
      runId,
      contract: resultContract as RunResultContract,
      reason: referenceDecision.reason,
      producerKind: "agent_session",
      producerRef: "session:default",
    });

    resultRevision = invalid.revision;
    resultStatus = "unavailable";
    log.warn(
      {
        runId,
        outcome,
        resultStatus,
        reasonClass: referenceDecision.reason,
      },
      "[run-result.agent] public result rejected — finalizing Failed",
    );
  } else if (referenceDecision.kind === "absent") {
    resultStatus = "absent";
  }

  const operationalTerminal: OperationalTerminal | null = terminalDecision
    ? {
        ...terminalDecision,
        reasonCodes: [
          ...new Set([
            ...terminalDecision.reasonCodes,
            ...(opts.causeReason ? [opts.causeReason] : []),
            ...(opts.continuationFailure?.reasons ?? []),
          ]),
        ],
        resultRevision,
        baselineGeneration:
          preparedRun.operationalIntegrityBaseline?.generation ?? null,
        evidenceIds: [],
        ...(operationalIntegrity &&
        "integrityLimit" in operationalIntegrity &&
        operationalIntegrity.integrityLimit
          ? { integrityLimit: operationalIntegrity.integrityLimit }
          : {}),
        ...(opts.infrastructureFailure
          ? { infrastructureFailure: opts.infrastructureFailure }
          : {}),
      }
    : null;
  const cleanupDue = new Date(
    endedAt.getTime() +
      (terminalStatus === "Crashed" ? gcAgeDays() * 86_400_000 : 0),
  );
  const operationalCleanup: OperationalCleanup | null = terminalDecision
    ? initialResourceCleanup({
        resourceKind: operationalResourceKind(preparedRun),
        workspace: preparedRun.agentWorkspace as NonNullable<
          Run["agentWorkspace"]
        >,
        state: terminalStatus === "Crashed" ? "retained" : "armed",
        armedAt: endedAt.toISOString(),
        dueAt: cleanupDue.toISOString(),
      })
    : null;

  const rows = await tx
    .update(runs)
    .set({
      status: terminalStatus,
      ...(operationalTerminal
        ? { operationalTerminal, operationalCleanup }
        : {}),
      endedAt,
      currentStepId: null,
    })
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.runKind, "agent"),
        inArray(runs.status, sourceStatuses),
      ),
    )
    .returning({
      projectId: runs.projectId,
      taskId: runs.taskId,
      agentId: runs.agentId,
      sourceAgentId: runs.sourceAgentId,
      agentActivitySnapshot: runs.agentActivitySnapshot,
      launchedAt: runs.launchedAt,
      agentWorkspace: runs.agentWorkspace,
      parentRunId: runs.parentRunId,
    });

  if (!rows[0]) {
    if (resultRevision !== null)
      throw new MaisterError(
        "CONFLICT",
        "agent terminal CAS lost after result publication; roll back the result",
        { details: { reason: "agent_terminal_cas_lost" } },
      );

    return { finalized: false };
  }
  await publication.publish();
  const row = original.run;

  if (
    (opts.undispatchedCancellation || opts.continuationFailure) &&
    locked.assignmentId
  ) {
    await tx
      .update(agentTurns)
      .set({ state: "superseded", completedAt: endedAt, updatedAt: endedAt })
      .where(
        and(
          eq(agentTurns.runId, runId),
          eq(agentTurns.executionAssignmentId, locked.assignmentId),
          opts.continuationFailure?.dispatchTurnId
            ? eq(agentTurns.id, opts.continuationFailure.dispatchTurnId)
            : undefined,
          eq(agentTurns.state, "claimed"),
          isNull(agentTurns.commandId),
        ),
      );
  }
  if (ownsContinuation)
    await tx
      .update(agentContinuationEpisodes)
      .set({
        state: "closed",
        claimToken: null,
        claimExpiresAt: null,
        dueAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(agentContinuationEpisodes.runId, runId),
          ne(agentContinuationEpisodes.state, "closed"),
        ),
      );
  await releaseAssignmentForRun(
    tx,
    runId,
    opts.assignmentReleaseReason ?? "run_terminal",
  );

  if (CLOSES_MESSAGE_TURNS[terminalStatus]) {
    const superseded = await supersedeUndispatchedMessageTurns(
      tx,
      [runId],
      endedAt,
    );

    if (superseded.length > 0)
      log.info(
        { runId, status: terminalStatus, count: superseded.length },
        "agent-queued-turns-superseded",
      );
  }

  if (operationalCleanup) {
    await tx
      .update(workspaces)
      .set({ scheduledRemovalAt: cleanupDue })
      .where(eq(workspaces.runId, runId));
  } else if (terminalStatus === "Abandoned") {
    const scheduledRemovalAt = new Date(
      endedAt.getTime() + gcAgeDays() * 86_400_000,
    );

    await tx
      .update(workspaces)
      .set({ scheduledRemovalAt })
      .where(eq(workspaces.runId, runId));
  }

  if (quarantine) await quarantineAgentInTx({ ...quarantine, tx });

  await revokeAgentRunTokensForRun(runId, tx);

  if (locked.executionRole === "primary" && terminalStatus !== "Crashed")
    await settleSourceQuestionContinuations(tx, runId);

  if (opts.closeOpenHitl) {
    await tx
      .update(hitlRequests)
      .set({
        respondedAt: endedAt,
        response: closedAnswerResponse("session_ended", endedAt),
      })
      .where(
        and(
          eq(hitlRequests.runId, runId),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.assignedQuestionVersion),
        ),
      );
  }
  if (opts.closeOpenHitl || terminalStatus === "Abandoned") {
    // Preserve answered questions and immutable receipts on all abandonment paths.
    const closed = await tx
      .update(hitlRequests)
      .set({ supersededAt: endedAt })
      .where(
        and(
          eq(hitlRequests.runId, runId),
          eq(hitlRequests.kind, "agent_question"),
          isNotNull(hitlRequests.assignedQuestionVersion),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    if (closed.length)
      await tx.update(taskClarifications)
        .set({ status: "cancelled", cancelReason: "session_ended" })
        .where(and(
          inArray(taskClarifications.sourceHitlRequestId, closed.map((row) => row.id)),
          eq(taskClarifications.status, "open"),
        ));
  }

  if (opts.closeAssignments?.kind === "user") {
    await cancelActiveAssignmentsForRun({
      db: tx,
      runId,
      actorId: opts.closeAssignments.actorId,
      eventKind: opts.closeAssignments.eventKind,
      reason: opts.closeAssignments.reason,
    });
  } else if (opts.closeAssignments?.kind === "system") {
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: opts.closeAssignments.reason,
    });
  }

  const retainedIncidentId =
    opts.continuationFailure && opts.causeReason
      ? await findAgentContinuationIncident(
          tx,
          runId,
          opts.continuationFailure.logicalKey,
          opts.causeReason,
        )
      : undefined;
  const incidentEpisodeIds = retainedIncidentId
    ? [retainedIncidentId]
    : await applyAgentTerminalIncidents(tx, {
        run: original.run,
        status: terminalStatus,
        endedAt,
        transitionId: terminalTransitionId,
        reason: opts.continuationFailure
          ? opts.reason
          : (opts.causeReason ?? opts.reason),
        continuationFailureReason: opts.continuationFailure
          ? opts.causeReason
          : undefined,
        terminal: operationalTerminal,
        reported:
          referenceDecision.kind === "valid" && operationalContract
            ? parseOperationalResult(
                referenceDecision.value,
                operationalContract,
              )
            : null,
      });

  if (row.projectId !== null)
    await emitWebhookEvent({
      db: tx,
      type: WEBHOOK_TYPE_BY_STATUS[terminalStatus],
      projectId: row.projectId,
      runId,
      data: {
        kind: "agent",
        agentId: row.agentId,
        ...(terminalStatus === "Review" ? { source: "agent" } : {}),
        ...(opts.reason && terminalStatus !== "Review"
          ? { reason: opts.reason }
          : {}),
      },
    });

  if (terminalStatus === "Review") {
    if (row.parentRunId || row.projectId) {
      await emitDomainEvent({
        db: tx,
        ...(row.parentRunId
          ? { kind: "run.review" as const, parentRunId: row.parentRunId }
          : { kind: "run.review_opened" as const }),
        ...runDomainEventScope(row),
        taskId: row.taskId,
        runId,
        actor: { type: "agent", id: row.agentId },
        payload: {
          runKind: "agent",
          agentId: row.agentId,
          status: terminalStatus,
          cause: "agent_exit" satisfies RunReviewCause,
          ...(resultStatus ? { resultStatus } : {}),
        },
      });
    }
  } else {
    const kind = terminalDecision
      ? DOMAIN_KIND_BY_OUTCOME[terminalDecision.status]
      : referenceDecision.kind === "invalid"
        ? "run.failed"
        : DOMAIN_KIND_BY_OUTCOME[outcome];
    let actor: DomainEventActor = { type: "agent", id: row.agentId };

    if (row.projectId && outcome === "Abandoned" && opts.projectOperatorUserId)
      actor = { type: "user", id: opts.projectOperatorUserId };
    if (row.companyId && opts.closeAssignments?.kind === "user") {
      const [human] = await tx
        .select()
        .from(actorIdentities)
        .where(eq(actorIdentities.id, opts.closeAssignments.actorId))
        .for("share");

      if (
        human?.kind !== "user" ||
        human.companyId !== row.companyId ||
        human.projectId !== null ||
        human.userId === null ||
        human.disabledAt !== null ||
        (locked.companyCancellationIntent != null &&
          locked.companyCancellationIntent.userId !== human.userId)
      )
        throw new MaisterError(
          "PRECONDITION",
          "Company cancellation requires its retained current human actor",
          {
            details: { reason: "company_cancellation_actor_unavailable" },
          },
        );
      actor = { type: "user", id: human.userId };
    }
    const event = {
      db: tx,
      ...runDomainEventScope(row),
      taskId: row.taskId,
      runId,
      actor,
      parentRunId: row.parentRunId,
      payload: {
        runKind: "agent",
        agentId: row.agentId,
        terminalTransitionId,
        incidentEpisodeIds,
        status: terminalStatus,
        ...(operationalTerminal
          ? {
              agentKind: "operational",
              effectiveOutcome: operationalTerminal.effectiveOutcome,
              resultRevision: operationalTerminal.resultRevision,
              successful: operationalTerminal.successful,
            }
          : {}),
        ...(opts.reason ? { reason: opts.reason } : {}),
        ...failureEvidence,
        ...(referenceDecision.kind === "invalid"
          ? {
              reason:
                referenceDecision.reason === "result_missing"
                  ? "result_missing"
                  : "result_invalid",
            }
          : {}),
        ...(resultStatus ? { resultStatus } : {}),
      },
    };

    if (kind === "run.done") await emitDomainEvent({ ...event, kind });
    else {
      const integrityLimit =
        opts.infrastructureFailure?.integrityLimit ??
        operationalTerminal?.integrityLimit;
      const executionCause =
        terminalDecision?.cause === "operational_execution_failed"
          ? agentTerminalCause("Failed", opts.causeReason ?? opts.reason, null)
          : null;
      const cause =
        executionCause?.code || executionCause?.reason
          ? executionCause
          : agentTerminalCause(
              terminalDecision?.status ?? outcome,
              terminalDecision?.cause ?? opts.causeReason ?? opts.reason,
              referenceDecision.kind === "invalid"
                ? referenceDecision.reason === "result_missing"
                  ? "result_missing"
                  : "result_invalid"
                : null,
            );

      await emitDomainEvent({
        ...event,
        kind,
        cause: {
          ...cause,
          ...(unsupportedAcpMessage
            ? { ...unsupportedAcpMessage, code: "ACP_PROTOCOL" as const }
            : {}),
          ...(integrityLimit ? { integrityLimit } : {}),
        },
      });
    }
  }

  let wokenPromptCommandIds: string[] = [];

  if (!opts.applicationCommandId) {
    const woken = await tx
      .update(executionCommands)
      .set({
        applicationNextRetryAt: null,
        updatedAt: sql`clock_timestamp()`,
      })
      .where(
        and(
          eq(executionCommands.runId, runId),
          eq(executionCommands.kind, "session.prompt"),
          inArray(executionCommands.state, ["succeeded", "failed", "fenced"]),
          eq(executionCommands.applicationState, "pending"),
          isNotNull(executionCommands.applicationNextRetryAt),
        ),
      )
      .returning({ id: executionCommands.id });

    wokenPromptCommandIds = woken.map((w) => w.id);
  }

  return {
    finalized: true,
    status: terminalStatus,
    endedAt,
    ...(wokenPromptCommandIds.length > 0 ? { wokenPromptCommandIds } : {}),
  };
}
