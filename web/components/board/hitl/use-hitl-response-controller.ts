"use client";

import { useIsClient } from "@/lib/use-is-client";
import type { ReviewSchema } from "@/components/board/hitl-decision-controls";
import type { RunHitlResponseProps } from "@/components/board/run-hitl-response";
import type { AssignedQuestionChosenDisposition } from "@/lib/hitl-assigned-question-view";
import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import type { HitlStoredResponse } from "@/lib/hitl-response-contract";
import type { BudgetBreachParkMode } from "@/lib/runs/budget-breach-fork";
import type { ReworkTargetPreview } from "@/lib/runs/rework-session-types";
import type { BudgetRestartPreview } from "@/lib/tasks/launch-budget-restart-contract";
import type { HitlErrorMessage } from "@/lib/ui-error-message";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";

import { buildHitlDecisionLabels } from "@/components/board/hitl/build-hitl-labels";
import {
  budgetBreachFromSchema,
  coerceFormFieldValue,
  consensusHitlFromSchema,
  formFieldsFromSchema,
} from "@/components/board/hitl-decision-controls";
import { requestPendingHitlFocus } from "@/components/board/pending-hitl-focus-restorer";
import {
  resolveInitialSessionPolicyForPreview,
  shouldRefreshPreviewOnRespondError,
} from "@/components/board/rework-policy-pickers";
import { useOptionalFeedback } from "@/components/feedback/feedback-provider";
import {
  canReplayHitlAnswer,
  flowQuestionAgent,
  isPendingHitlDeliveryState,
  isStoredAnswerDeliveryReason,
} from "@/lib/hitl-response-contract";
import { budgetRestartPreviewSchema } from "@/lib/tasks/launch-budget-restart-contract";
import {
  isStaleViewErrorCode,
  resolveHitlErrorMessage,
  resolveUiErrorMessageKey,
} from "@/lib/ui-error-message";

export type ReviewFeedbackPreview = {
  reviewSource: {
    scope: "review";
    baseCommit: string;
    fingerprint: string;
  };
  feedback: {
    fingerprint: string;
    target: { nodeId: string; commentsVar: string };
    openThreadIds: string[];
    resolvedThreadCount: number;
    gateChatMessageCount: number;
    payload: string;
  };
  reworkTargets?: ReworkTargetPreview[];
  confirmationFingerprint?: string;
};

export type PendingReviewRework = {
  response: Record<string, unknown>;
  preview: ReviewFeedbackPreview;
  workspacePolicy: WorkspacePolicy;
  sessionPolicy: SessionPolicy;
};

export type LocalAnswerState = {
  requestKey: string;
  payload: HitlStoredResponse | null;
  reconciling: boolean;
  completed?: boolean;
};

export type RefusalState = {
  requestKey: string;
  descriptor: HitlErrorMessage;
  reason: unknown;
};

export function useHitlResponseController({
  runId,
  hitlRequestId,
  kind,
  answerState,
  storedResponse,
  claimStage,
  schema,
  canAct,
  surface = "flow",
  onRespond,
  restoreFocusAfterResponse = false,
  additionalNote,
  assignedContinuation,
}: RunHitlResponseProps) {
  const t = useTranslations("run");
  const ready = useIsClient();
  const router = useRouter();
  const feedback = useOptionalFeedback();
  const [pending, startTransition] = useTransition();
  const submissionOrdinal = useRef(0);
  const [busyRequestKey, setBusyRequestKey] = useState<string | null>(null);
  const [responseSlow, setResponseSlow] = useState(false);
  const [errorState, setErrorState] = useState<{
    requestKey: string;
    message: string | null;
  } | null>(null);
  const [refusal, setRefusal] = useState<RefusalState | null>(null);
  const [diagnosticState, setDiagnosticState] = useState<{
    requestKey: string;
    code: string | null;
  } | null>(null);
  const [localAnswer, setLocalAnswer] = useState<LocalAnswerState | null>(null);

  const requestKey = `${runId}:${hitlRequestId}`;
  const busy = busyRequestKey === requestKey;
  const responseInProgress = busy || pending;
  const error =
    refusal?.requestKey === requestKey
      ? t(refusal.descriptor.key, refusal.descriptor.values)
      : errorState?.requestKey === requestKey
        ? errorState.message
        : null;
  const diagnostic =
    diagnosticState?.requestKey === requestKey ? diagnosticState.code : null;
  // D-G2: a dead session's stored answer is evidence, not a pending delivery —
  // the crash boundary closes the row and Recover asks afresh, so a retry
  // could only loop the same 409.
  const sessionEnded =
    refusal?.requestKey === requestKey &&
    refusal.descriptor.key.startsWith("errorReasons.session_ended");

  function setError(message: string | null): void {
    setRefusal(null);
    setErrorState({ requestKey, message });
    setDiagnosticState({ requestKey, code: null });
  }

  function setDiagnostic(code: string | null): void {
    setDiagnosticState({ requestKey, code });
  }

  const activeRequestKey = useRef<string | null>(requestKey);
  const storedActionRef = useRef<HTMLButtonElement | null>(null);

  // Invalidate pending callbacks in the same commit that removes their card.
  useLayoutEffect(() => {
    activeRequestKey.current = requestKey;

    return () => {
      activeRequestKey.current = null;
    };
  }, [requestKey]);

  useEffect(() => {
    if (!busy) return;

    const timer = window.setTimeout(() => setResponseSlow(true), 8_000);

    return () => window.clearTimeout(timer);
  }, [busy]);

  const nodeQuestionAgent = flowQuestionAgent(schema);
  const currentAnswer =
    localAnswer?.requestKey === requestKey ? localAnswer : null;
  const budgetClaimCanBeReplaced =
    kind === "budget_breach" && claimStage === "failed";
  const isStored =
    (answerState === "answer_stored" || currentAnswer !== null) &&
    !budgetClaimCanBeReplaced;
  const canReplaySubmittedAnswer = canReplayHitlAnswer(kind, schema);
  const retryPayload =
    answerState === "answer_stored"
      ? storedResponse && "response" in storedResponse && additionalNote
        ? { ...storedResponse, additionalNote }
        : storedResponse
      : (currentAnswer?.payload ?? null);

  useEffect(() => {
    if (currentAnswer !== null && !busy) storedActionRef.current?.focus();
  }, [currentAnswer, busy]);

  const [json, setJson] = useState("{}");
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [chosenDispositionState, setChosenDispositionState] = useState<{
    requestKey: string;
    disposition: AssignedQuestionChosenDisposition | null;
  } | null>(null);
  const defaultChosenDisposition: AssignedQuestionChosenDisposition | null =
    !assignedContinuation
      ? null
      : assignedContinuation.requestedDisposition === "human_choice"
        ? null
        : assignedContinuation.feasibleDispositions.includes(
              assignedContinuation.requestedDisposition,
            )
          ? assignedContinuation.requestedDisposition
          : (assignedContinuation.feasibleDispositions[0] ?? null);
  const chosenDisposition: AssignedQuestionChosenDisposition | null =
    !assignedContinuation
      ? null
      : chosenDispositionState?.requestKey === requestKey &&
          chosenDispositionState.disposition !== null &&
          assignedContinuation.feasibleDispositions.includes(
            chosenDispositionState.disposition,
          )
        ? chosenDispositionState.disposition
        : defaultChosenDisposition;
  const setChosenDisposition = (
    next: AssignedQuestionChosenDisposition | null,
  ): void => {
    setChosenDispositionState({ requestKey, disposition: next });
  };
  const [comments, setComments] = useState("");
  const [pendingReviewRework, setPendingReviewRework] =
    useState<PendingReviewRework | null>(null);
  const [selectedWorkspacePolicyState, setSelectedWorkspacePolicyState] =
    useState<{ requestKey: string; policy: WorkspacePolicy } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [budgetParkMode, setBudgetParkMode] =
    useState<BudgetBreachParkMode>("snapshot");
  const [budgetBranchName, setBudgetBranchName] = useState("");
  const [budgetDropWorkspace, setBudgetDropWorkspace] = useState(false);
  const [confirmingBudgetAbandon, setConfirmingBudgetAbandon] = useState(false);
  const [budgetRestartPreview, setBudgetRestartPreview] =
    useState<BudgetRestartPreview | null>(null);
  const [loadingBudgetRestart, setLoadingBudgetRestart] = useState(false);
  // Pre-fill the raise input with the suggested ceiling = breached current × 2
  // (spec §6.2). `current` ≥ the breached limit at escalate, so current × 2 is
  // always a valid suggestion (> limit). Empty for non-budget kinds.
  const [budgetCeiling, setBudgetCeiling] = useState(() => {
    const breach = budgetBreachFromSchema(schema);

    return breach ? String(breach.current * 2) : "";
  });

  function errorMessage(code: unknown): string {
    return t(resolveUiErrorMessageKey(code));
  }

  function reportError(
    body: {
      code?: unknown;
      details?: { reason?: unknown; causeCode?: unknown } | null;
    },
    submissionId = `${requestKey}:${++submissionOrdinal.current}`,
  ): void {
    const descriptor = resolveHitlErrorMessage({
      ...body,
      surface,
      answerState: isStored ? "answer_stored" : "open",
    });
    const message = t(descriptor.key, descriptor.values);

    setRefusal({ requestKey, descriptor, reason: body.details?.reason });
    setDiagnostic(descriptor.causeCode ?? null);

    if (body.code === "HITL_TIMEOUT") {
      feedback?.error({ message, mutationId: `hitl-terminal:${submissionId}` });
    }

    if (
      body.details?.reason === "permission_resume_in_flight" ||
      body.details?.reason === "option_mismatch"
    ) {
      setLocalAnswer({ requestKey, payload: null, reconciling: true });
    }

    if (isStaleViewErrorCode(body.code)) {
      startTransition(() => router.refresh());
    }
  }

  async function post(payload: Record<string, unknown>): Promise<void> {
    const submissionId = `${requestKey}:${++submissionOrdinal.current}`;

    setBusyRequestKey(requestKey);
    setResponseSlow(false);
    setError(null);

    try {
      const res = await fetch(
        `/api/runs/${runId}/hitl/${hitlRequestId}/respond`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        },
      );

      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as {
          code?: string;
          details?: { reason?: string; causeCode?: string };
        } | null;

        if (activeRequestKey.current !== requestKey) return;

        if (
          data?.code === "EXECUTOR_UNAVAILABLE" &&
          isStoredAnswerDeliveryReason(data.details?.reason)
        ) {
          setLocalAnswer({
            requestKey,
            payload: canReplaySubmittedAnswer
              ? (payload as HitlStoredResponse)
              : null,
            reconciling: !canReplaySubmittedAnswer,
          });
        }
        const isReviewReworkPayload =
          typeof payload.reviewSourceFingerprint === "string" &&
          payload.response !== null &&
          typeof payload.response === "object" &&
          !Array.isArray(payload.response);

        if (
          shouldRefreshPreviewOnRespondError(
            res.status,
            data?.details?.reason,
            data?.code,
            isReviewReworkPayload,
          )
        ) {
          const { confirmationFingerprint: _drop, ...baseResponse } =
            payload.response as Record<string, unknown>;
          void _drop;
          reportError(data ?? {}, submissionId);
          await previewReviewRework(baseResponse, { preserveError: true });

          return;
        }
        reportError(data ?? {}, submissionId);

        return;
      }

      const accepted = (await res.json().catch(() => null)) as {
        state?: string;
      } | null;

      if (activeRequestKey.current !== requestKey) return;

      if (res.status === 202 && accepted?.state === "resume-queued") {
        setLocalAnswer({
          requestKey,
          payload: null,
          reconciling: true,
          completed: true,
        });
      } else if (
        res.status === 202 &&
        (isPendingHitlDeliveryState(accepted?.state) ||
          (nodeQuestionAgent && accepted?.state === "accepted"))
      ) {
        setLocalAnswer({
          requestKey,
          payload: canReplaySubmittedAnswer
            ? (payload as HitlStoredResponse)
            : null,
          reconciling: !canReplaySubmittedAnswer,
        });
      }

      if (onRespond) {
        onRespond();
      } else {
        if (restoreFocusAfterResponse) {
          requestPendingHitlFocus(
            runId,
            kind === "decision_request" ? "plan-decision" : "first",
          );
        }

        startTransition(() => router.refresh());
      }
    } catch {
      if (activeRequestKey.current === requestKey) {
        if (
          kind === "budget_breach" &&
          payload.optionId === "restart" &&
          payload.restartLaunch
        ) {
          setLocalAnswer({
            requestKey,
            payload: payload as HitlStoredResponse,
            reconciling: false,
          });
        }
        setError(t("deliveryUnconfirmed"));
      }
    } finally {
      if (activeRequestKey.current === requestKey) setBusyRequestKey(null);
    }
  }

  async function previewReviewRework(
    response: Record<string, unknown>,
    opts: { preserveError?: boolean; explicitSessionPolicy?: SessionPolicy } = {},
  ): Promise<void> {
    setBusyRequestKey(requestKey);
    setResponseSlow(false);
    setPreviewError(null);
    if (!opts.preserveError) setError(null);

    const requestedWorkspace = (
      typeof response.workspacePolicy === "string"
        ? response.workspacePolicy
        : "keep"
    ) as WorkspacePolicy;

    try {
      const res = await fetch(
        `/api/runs/${runId}/hitl/${hitlRequestId}/review-feedback-preview`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ response }),
        },
      );

      if (activeRequestKey.current !== requestKey) return;
      const body = (await res.json().catch(() => null)) as
        | (ReviewFeedbackPreview & {
            code?: string;
            details?: { reason?: string };
          })
        | null;

      if (activeRequestKey.current !== requestKey) return;
      if (!res.ok || body === null || !("feedback" in body)) {
        if (pendingReviewRework) {
          const msg = resolveHitlErrorMessage({
            code: body?.code,
            details: body?.details,
            surface,
          });
          setPreviewError(t(msg.key, msg.values));
        } else {
          reportError(body ?? {});
        }

        return;
      }

      const target = body.reworkTargets?.find(
        (item) => item.targetNodeId === body.feedback.target.nodeId,
      );
      const sessionPolicy =
        opts.explicitSessionPolicy ??
        resolveInitialSessionPolicyForPreview(target, requestedWorkspace);

      setPendingReviewRework({
        response,
        preview: body,
        workspacePolicy: requestedWorkspace,
        sessionPolicy,
      });
    } catch {
      if (activeRequestKey.current !== requestKey) return;
      if (pendingReviewRework) {
        setPreviewError(errorMessage("EXECUTOR_UNAVAILABLE"));
      } else {
        setError(errorMessage("EXECUTOR_UNAVAILABLE"));
      }
    } finally {
      if (activeRequestKey.current === requestKey) setBusyRequestKey(null);
    }
  }

  function handlePreviewWorkspaceChange(nextPolicy: WorkspacePolicy): void {
    if (!pendingReviewRework) return;
    const target = pendingReviewRework.preview.reworkTargets?.find(
      (item) =>
        item.targetNodeId === pendingReviewRework.preview.feedback.target.nodeId,
    );
    const nextSession = resolveInitialSessionPolicyForPreview(target, nextPolicy);

    setSelectedWorkspacePolicyState({ requestKey, policy: nextPolicy });
    void previewReviewRework({
      ...pendingReviewRework.response,
      workspacePolicy: nextPolicy,
      sessionPolicy: nextSession,
    });
  }

  function handlePreviewSessionChange(nextSession: SessionPolicy): void {
    if (!pendingReviewRework) return;
    void previewReviewRework(
      {
        ...pendingReviewRework.response,
        workspacePolicy: pendingReviewRework.workspacePolicy,
        sessionPolicy: nextSession,
      },
      { explicitSessionPolicy: nextSession },
    );
  }

  function confirmReviewRework(): void {
    if (pendingReviewRework === null) return;

    const { preview, response, workspacePolicy, sessionPolicy } =
      pendingReviewRework;
    const payloadResponse: Record<string, unknown> = {
      ...response,
      workspacePolicy,
      sessionPolicy,
      ...(workspacePolicy !== "keep" && preview.confirmationFingerprint
        ? { confirmationFingerprint: preview.confirmationFingerprint }
        : {}),
    };

    setPendingReviewRework(null);
    setPreviewError(null);
    void post({
      response: payloadResponse,
      reviewSourceFingerprint: preview.reviewSource.fingerprint,
      reviewFeedbackFingerprint: preview.feedback.fingerprint,
    });
  }

  function submitJson(): void {
    let parsed: unknown;

    try {
      parsed = JSON.parse(json);
    } catch {
      setError(t("errorInvalidJson"));

      return;
    }

    if (assignedContinuation && !chosenDisposition) {
      setError(t("assignedQuestion.chooseDispositionRequired"));

      return;
    }

    void post({
      response: parsed,
      ...(chosenDisposition ? { chosenDisposition } : {}),
    });
  }

  function handleFormFieldChange(name: string, value: string): void {
    setFormValues((prev) => ({ ...prev, [name]: value }));
  }

  function submitForm(): void {
    if (assignedContinuation && !chosenDisposition) {
      setError(t("assignedQuestion.chooseDispositionRequired"));

      return;
    }

    const fields = formFieldsFromSchema(schema) ?? [];
    const response: Record<string, unknown> = {};

    for (const field of fields) {
      const raw = formValues[field.name];

      if (raw === undefined || raw === "") continue;

      response[field.name] = coerceFormFieldValue(field.type, raw);
    }

    void post({
      response,
      ...(chosenDisposition ? { chosenDisposition } : {}),
    });
  }

  const activeBudgetClaim =
    kind === "budget_breach" &&
    claimStage != null &&
    claimStage !== "failed" &&
    claimStage !== "relaunch_failed";
  // A saved restart can be retried while its claim excludes new choices.
  // Both actions require a hydrated, idle controller.
  const retryDisabled =
    (kind === "budget_breach" && !ready) ||
    busy ||
    pending ||
    loadingBudgetRestart ||
    !canAct;
  const disabled = retryDisabled || activeBudgetClaim;

  const reviewSchema =
    schema &&
    typeof schema === "object" &&
    (schema as ReviewSchema & { review?: boolean }).review
      ? (schema as ReviewSchema)
      : null;
  const consensusHitl =
    kind === "human" ? consensusHitlFromSchema(schema) : null;

  const isReworkDecision = (d: string): boolean => {
    if (!reviewSchema) return false;
    const transitions = reviewSchema.transitions ?? {};
    const reworkTargets = reviewSchema.reworkTargets ?? [];

    return (
      Object.hasOwn(transitions, d) && reworkTargets.includes(transitions[d])
    );
  };

  function handleDecision(decision: string): void {
    const response: Record<string, unknown> = { decision };
    const trimmed = comments.trim();

    if (consensusHitl && decision === "provide-resolution") {
      if (!trimmed) {
        setError(t("consensusResolutionRequired"));

        return;
      }

      response.resolution = trimmed;
    } else if (trimmed) {
      response.comments = trimmed;
    }

    const policies = (reviewSchema?.workspacePolicies ?? []) as WorkspacePolicy[];
    const chosenWorkspace: WorkspacePolicy =
      selectedWorkspacePolicyState?.requestKey === requestKey &&
      policies.includes(selectedWorkspacePolicyState.policy)
        ? selectedWorkspacePolicyState.policy
        : (policies[0] ?? "keep");

    if (isReworkDecision(decision)) {
      response.workspacePolicy = chosenWorkspace;
      void previewReviewRework(response);
    } else {
      void post({ response });
    }
  }

  function handleSendBack(): void {
    const decisions = reviewSchema?.allowedDecisions ?? [];
    const reworkDecision =
      decisions.find((d) => isReworkDecision(d)) ?? "rework";

    handleDecision(reworkDecision);
  }

  function handleBudgetRaise(): void {
    const breach = budgetBreachFromSchema(schema);
    const trimmed = budgetCeiling.trim();
    const n = Number(trimmed);

    if (
      trimmed === "" ||
      !Number.isInteger(n) ||
      n <= 0 ||
      (breach && n <= breach.limit)
    ) {
      setError(t("budgetRaiseInvalid"));

      return;
    }

    void post({
      optionId: "raise",
      response: { dimension: breach?.meter, newLimit: n },
    });
  }

  async function handleBudgetRestart(): Promise<void> {
    setLoadingBudgetRestart(true);
    try {
      const result = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/hitl/${encodeURIComponent(hitlRequestId)}/restart-preview`,
        { cache: "no-store" },
      );

      if (!result.ok) throw new Error("Restart preview unavailable");
      const preview = budgetRestartPreviewSchema.parse(await result.json());

      if (activeRequestKey.current === requestKey) {
        setBudgetRestartPreview(preview);
      }
    } catch {
      if (activeRequestKey.current === requestKey) {
        setError(t("budgetRestartPreviewUnavailable"));
      }
    } finally {
      if (activeRequestKey.current === requestKey) {
        setLoadingBudgetRestart(false);
      }
    }
  }

  function handleBudgetPark(): void {
    const branchName = budgetBranchName.trim();

    if (budgetParkMode === "export" && branchName.length === 0) {
      setError(t("budgetParkBranchRequired"));

      return;
    }

    void post({
      optionId: "park",
      response: {
        mode: budgetParkMode,
        ...(budgetParkMode === "export" ? { branchName } : {}),
      },
    });
  }

  function handleBudgetAbandon(): void {
    if (budgetDropWorkspace) {
      setConfirmingBudgetAbandon(true);

      return;
    }

    void post({
      optionId: "abandon",
      response: { dropWorkspace: budgetDropWorkspace },
    });
  }

  function confirmBudgetAbandon(): void {
    void post({
      optionId: "abandon",
      response: { dropWorkspace: budgetDropWorkspace },
    });
  }

  const labels = buildHitlDecisionLabels((key, values) => t(key, values), {
    kind,
    busy,
    nodeQuestionAgent,
    assignedDisposition: assignedContinuation ? chosenDisposition : undefined,
  });

  const specialized =
    kind === "budget_breach" ||
    kind === "infra_recovery" ||
    kind === "hook_trip" ||
    kind === "node_interrupt" ||
    kind === "decision_request" ||
    reviewSchema !== null ||
    consensusHitl !== null;

  return {
    requestKey,
    busy,
    responseInProgress,
    responseSlow,
    error,
    diagnostic,
    refusal,
    sessionEnded,
    nodeQuestionAgent,
    currentAnswer,
    isStored,
    retryPayload,
    retryDisabled,
    storedActionRef,
    json,
    setJson,
    formValues,
    handleFormFieldChange,
    chosenDisposition,
    setChosenDisposition,
    comments,
    setComments,
    pendingReviewRework,
    setPendingReviewRework,
    selectedWorkspacePolicyState,
    setSelectedWorkspacePolicyState,
    previewError,
    setPreviewError,
    budgetParkMode,
    setBudgetParkMode,
    budgetBranchName,
    setBudgetBranchName,
    budgetDropWorkspace,
    setBudgetDropWorkspace,
    confirmingBudgetAbandon,
    setConfirmingBudgetAbandon,
    budgetRestartPreview,
    setBudgetRestartPreview,
    budgetCeiling,
    setBudgetCeiling,
    disabled,
    reviewSchema,
    specialized,
    labels,
    post,
    handlePreviewWorkspaceChange,
    handlePreviewSessionChange,
    confirmReviewRework,
    submitJson,
    submitForm,
    handleDecision,
    handleSendBack,
    handleBudgetRaise,
    handleBudgetRestart,
    handleBudgetPark,
    handleBudgetAbandon,
    confirmBudgetAbandon,
    refreshPage: () => router.refresh(),
  };
}
