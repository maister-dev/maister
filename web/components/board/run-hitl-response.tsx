"use client";

import type {
  NodeInterruptOptionMatrixView,
  ReviewThreadCountsView,
} from "@/components/board/hitl-decision-controls";
import type { AssignedQuestionContinuationView } from "@/lib/hitl-assigned-question-view";
import type {
  HitlAnswerState,
  HitlStoredResponse,
  HumanAnswerAttribution,
} from "@/lib/hitl-response-contract";
import type { HitlOption } from "@/lib/queries/hitl";
import type {
  BudgetBreachAvailableOption,
  BudgetBreachClaimStage,
  BudgetBreachProgressDto,
} from "@/lib/runs/budget-breach-fork";
import type { ReactElement } from "react";

import { AssignedQuestionCheckpointPanel } from "@/components/board/hitl/assigned-question-controls";
import { LegacyRunHitlResponse } from "@/components/board/hitl/legacy-run-hitl-response";
import { RunStructuredAskCard } from "@/components/hitl/run-structured-ask-card";
import {
  structuredAskDeclaration,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";

export interface RunHitlResponseProps {
  runId: string;
  hitlRequestId: string;
  kind:
    | "permission"
    | "form"
    | "human"
    | "agent_question"
    | "infra_recovery"
    | "budget_breach"
    | "hook_trip"
    | "node_interrupt"
    | "decision_request";
  options: HitlOption[];
  answerState: HitlAnswerState;
  canRetryDelivery?: boolean;
  displayedAskResponse?: { answers: Record<string, unknown> };
  lookupLabels?: Record<string, Record<string, string>>;
  declarationFingerprint?: string;
  storedResponse: HitlStoredResponse | null;
  availableOptions?: BudgetBreachAvailableOption[];
  nodeInterrupt?: NodeInterruptOptionMatrixView | null;
  budgetProgress?: BudgetBreachProgressDto | null;
  claimStage?: BudgetBreachClaimStage | null;
  schema: unknown;
  currentUserId?: string;
  prompt?: string;
  additionalNote?: string;
  answerAttribution?: HumanAnswerAttribution | null;
  canAct: boolean;
  surface?: "flow" | "scratch";
  onRespond?: () => void;
  restoreFocusAfterResponse?: boolean;
  compact?: boolean;
  criticality?: "low" | "medium" | "high" | "critical" | null;
  reviewCounts?: ReviewThreadCountsView | null;
  canReadRepoFiles?: boolean;
  pendingPlanDecisionIds?: readonly string[] | null;
  planDecisionPosition?: { index: number; total: number } | null;
  assignedContinuation?: AssignedQuestionContinuationView | null;
}

export function RunHitlResponse(props: RunHitlResponseProps): ReactElement {
  const definition = versionedStructuredAskPublicationSchema.safeParse(
    structuredAskDeclaration(props.schema),
  );

  const requestKey = `${props.runId}:${props.hitlRequestId}`;

  if (props.assignedContinuation?.recoverableCheckpoint) {
    return (
      <AssignedQuestionCheckpointPanel
        key={requestKey}
        additionalNote={props.additionalNote}
        answerAttribution={props.answerAttribution}
        canAct={props.canAct}
        displayedAskResponse={props.displayedAskResponse}
        hitlRequestId={props.hitlRequestId}
        runId={props.runId}
        storedResponse={props.storedResponse}
        view={props.assignedContinuation}
        onActionComplete={props.onRespond}
      />
    );
  }

  if (!definition.success)
    return <LegacyRunHitlResponse key={requestKey} {...props} />;
  const stored = props.storedResponse;

  return (
    <RunStructuredAskCard
      key={requestKey}
      assignedContinuation={props.assignedContinuation}
      answer={
        props.answerState === "answer_stored"
          ? {
              response:
                stored && "response" in stored
                  ? stored.response
                  : (props.displayedAskResponse ?? { answers: {} }),
              note: props.additionalNote,
              lookupLabels: props.lookupLabels,
              attribution: props.answerAttribution,
            }
          : undefined
      }
      canAct={props.canAct && Boolean(props.currentUserId)}
      canRetryDelivery={props.canRetryDelivery}
      declarationFingerprint={props.declarationFingerprint}
      pendingDelivery={props.answerState === "answer_stored"}
      requestId={props.hitlRequestId}
      runId={props.runId}
      schema={definition.data}
      title={props.prompt}
      userId={props.currentUserId ?? ""}
      onRespond={props.onRespond}
    />
  );
}
