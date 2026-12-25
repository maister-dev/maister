"use client";

import type { HitlOption } from "@/lib/queries/hitl";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";
import type {
  HitlAnswerState,
  HitlStoredResponse,
} from "@/lib/hitl-response-contract";
import type { ReactElement } from "react";
import type {
  ReviewSchema,
  ReviewThreadCountsView,
} from "@/components/board/hitl-decision-controls";
import type {
  BudgetBreachAvailableOption,
  BudgetBreachClaimStage,
  BudgetBreachParkMode,
  BudgetBreachProgressDto,
} from "@/lib/runs/budget-breach-fork";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { ArrowPathIcon } from "@heroicons/react/24/outline";

import { RunStructuredAskCard } from "@/components/hitl/run-structured-ask-card";
import {
  structuredAskDeclaration,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";
import { Button } from "@/components/ui/button";
import { useIsClient } from "@/lib/use-is-client";
import { flowQuestionAgent } from "@/lib/hitl-response-contract";
import {
  HitlDecisionControls,
  type NodeInterruptOptionMatrixView,
  budgetBreachFromSchema,
  coerceFormFieldValue,
  consensusHitlFromSchema,
  formFieldsFromSchema,
  permissionOptionLabel,
} from "@/components/board/hitl-decision-controls";
import { requestPendingHitlFocus } from "@/components/board/pending-hitl-focus-restorer";
import {
  canReplayHitlAnswer,
  isPendingHitlDeliveryState,
  isStoredAnswerDeliveryReason,
} from "@/lib/hitl-response-contract";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import {
  budgetRestartPreviewSchema,
  type BudgetRestartPreview,
} from "@/lib/tasks/launch-budget-restart-contract";
import { useOptionalFeedback } from "@/components/feedback/feedback-provider";
import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import type { ReworkTargetPreview } from "@/lib/runs/rework-session-types";
import {
  ReworkPolicyPickers,
  resolveInitialSessionPolicyForPreview,
  shouldRefreshPreviewOnRespondError,
} from "@/components/board/rework-policy-pickers";
import {
  isStaleViewErrorCode,
  resolveHitlErrorMessage,
  resolveUiErrorMessageKey,
  type HitlErrorMessage,
} from "@/lib/ui-error-message";

type ReviewFeedbackPreview = {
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

type PendingReviewRework = {
  response: Record<string, unknown>;
  preview: ReviewFeedbackPreview;
  workspacePolicy: WorkspacePolicy;
  sessionPolicy: SessionPolicy;
};

function HitlResponseStatus({
  detail,
  slow,
  slowText,
  title,
}: {
  detail: string;
  slow: boolean;
  slowText: string;
  title: string;
}): ReactElement {
  return (
    <div
      aria-live="polite"
      className="flex items-start gap-3 rounded-[10px] border border-accent-4/40 bg-accent-4-soft p-3 text-accent-4"
      data-testid="hitl-response-in-progress"
      role="status"
    >
      <ArrowPathIcon
        aria-hidden="true"
        className="mt-0.5 h-4 w-4 flex-none animate-spin"
      />
      <div className="min-w-0">
        <p className="font-mono text-[11px] font-bold">{title}</p>
        <p className="mt-0.5 font-mono text-[10.5px] leading-[1.45] text-ink-2">
          {detail}
        </p>
        {slow ? (
          <p className="mt-2 border-t border-accent-4/20 pt-2 font-mono text-[10.5px] leading-[1.45] text-amber">
            {slowText}
          </p>
        ) : null}
      </div>
    </div>
  );
}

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
    // ADR-161: the operator node interrupt.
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
  // ADR-161: the server-owned interrupt matrix, passed straight through.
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
  // ADR-071 Task 13: server-computed open/outdated review-thread counts for
  // the run-detail gate panel; board/inbox consumers omit it (no badges, no
  // approve soft-warn there).
  reviewCounts?: ReviewThreadCountsView | null;
  // Server-derived `readRepoFiles` on the run's project; gates the consensus
  // draft download link and the Plan-review document (the payload route
  // enforces the same action).
  canReadRepoFiles?: boolean;
  // Run detail only (ADR-137): the Plan-review children still open on the
  // page, and a child's 1-based place in its parent's decision order.
  pendingPlanDecisionIds?: readonly string[] | null;
  planDecisionPosition?: { index: number; total: number } | null;
}

export function RunHitlResponse(props: RunHitlResponseProps): ReactElement {
  const definition = versionedStructuredAskPublicationSchema.safeParse(
    structuredAskDeclaration(props.schema),
  );

  if (!definition.success) return <LegacyRunHitlResponse {...props} />;
  const stored = props.storedResponse;

  return (
    <RunStructuredAskCard
      key={props.hitlRequestId}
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

function LegacyRunHitlResponse({
  runId,
  hitlRequestId,
  kind,
  options,
  answerState,
  storedResponse,
  availableOptions,
  nodeInterrupt,
  budgetProgress,
  claimStage,
  schema,
  canAct,
  surface = "flow",
  onRespond,
  restoreFocusAfterResponse = false,
  compact,
  criticality,
  reviewCounts,
  canReadRepoFiles = false,
  pendingPlanDecisionIds,
  planDecisionPosition,
  answerAttribution,
  additionalNote,
}: RunHitlResponseProps): ReactElement {
  const t = useTranslations("run");
  const tAsk = useTranslations("structuredAsk");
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
  const [refusal, setRefusal] = useState<{
    requestKey: string;
    descriptor: HitlErrorMessage;
    reason: unknown;
  } | null>(null);
  const [diagnosticState, setDiagnosticState] = useState<{
    requestKey: string;
    code: string | null;
  } | null>(null);
  const [localAnswer, setLocalAnswer] = useState<{
    requestKey: string;
    payload: HitlStoredResponse | null;
    reconciling: boolean;
    completed?: boolean;
  } | null>(null);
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
  const activeRequestKey = useRef(requestKey);
  const storedActionRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeRequestKey.current = requestKey;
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

  // Map a typed MaisterError `code` to a localized message. Unknown codes fall
  // back to the generic message so the user never sees a raw code like CONFLICT.
  function errorMessage(code: unknown): string {
    return t(resolveUiErrorMessageKey(code));
  }

  // A refusal that means this card no longer reflects the run. Leaving it as
  // rendered hands the operator live-looking buttons on a request the server
  // will keep refusing, which is how a stale permission card outlives its run.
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
          void previewReviewRework(baseResponse, {
            preserveError: true,
          });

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
        )
          setLocalAnswer({
            requestKey,
            payload: payload as HitlStoredResponse,
            reconciling: false,
          });
        setError(t("deliveryUnconfirmed"));
      }
    } finally {
      setBusyRequestKey((current) => (current === requestKey ? null : current));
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
      const body = (await res.json().catch(() => null)) as
        (ReviewFeedbackPreview & {
          code?: string;
          details?: { reason?: string };
        }) | null;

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
      if (pendingReviewRework) {
        setPreviewError(errorMessage("EXECUTOR_UNAVAILABLE"));
      } else {
        setError(errorMessage("EXECUTOR_UNAVAILABLE"));
      }
    } finally {
      setBusyRequestKey((current) => (current === requestKey ? null : current));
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

    void post({ response: parsed });
  }

  function handleFormFieldChange(name: string, value: string): void {
    setFormValues((prev) => ({ ...prev, [name]: value }));
  }

  // Structured form (intake): build the response object from the per-field
  // values, coercing by the field's declared type. The server re-validates
  // against the stored form_schema, so omitted/required fields surface as a
  // NEEDS_INPUT error rather than failing client-side.
  function submitForm(): void {
    const fields = formFieldsFromSchema(schema) ?? [];
    const response: Record<string, unknown> = {};

    for (const field of fields) {
      const raw = formValues[field.name];

      if (raw === undefined || raw === "") continue;

      response[field.name] = coerceFormFieldValue(field.type, raw);
    }

    void post({ response });
  }

  const ready = useIsClient();
  const activeBudgetClaim =
    kind === "budget_breach" &&
    claimStage != null &&
    claimStage !== "failed" &&
    claimStage !== "relaunch_failed";
  const disabled =
    (kind === "budget_breach" && !ready) ||
    busy ||
    pending ||
    loadingBudgetRestart ||
    !canAct ||
    activeBudgetClaim;

  // M11a graph review HITL: the row's schema declares the allow-list.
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
    }

    if (isReworkDecision(decision)) {
      void previewReviewRework(response);
    } else {
      void post({ response });
    }
  }

  function handleSendBack(): void {
    // Rework/send-back: pick the first rework decision or fall back to "rework".
    const decisions = reviewSchema?.allowedDecisions ?? [];
    const reworkDecision =
      decisions.find((d) => isReworkDecision(d)) ?? "rework";

    handleDecision(reworkDecision);
  }

  // budget_breach raise: POST the canonical object while the service still
  // accepts the legacy raiseTo/number response payloads for old clients.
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

      if (activeRequestKey.current === requestKey)
        setBudgetRestartPreview(preview);
    } catch {
      if (activeRequestKey.current === requestKey)
        setError(t("budgetRestartPreviewUnavailable"));
    } finally {
      if (activeRequestKey.current === requestKey)
        setLoadingBudgetRestart(false);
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

  const labels = {
    criticalityLabel: t("criticalityLabel"),
    "criticality.low": t("criticality.low"),
    "criticality.medium": t("criticality.medium"),
    "criticality.high": t("criticality.high"),
    "criticality.critical": t("criticality.critical"),
    reviewComments: t("reviewComments"),
    decisionApprove: t("decisionApprove"),
    decisionRework: t("decisionRework"),
    permissionAllowOnce: t("permissionAllowOnce"),
    permissionAllowWithUpdates: t("permissionAllowWithUpdates"),
    permissionAllowAlways: t("permissionAllowAlways"),
    permissionReject: t("permissionReject"),
    sendBackWithComments: t("sendBackWithComments"),
    responseLabel: t("responseLabel"),
    responseHint: t("responseHint"),
    schemaLabel: t("schemaLabel"),
    submit:
      kind === "agent_question"
        ? busy
          ? t("answeringClarification")
          : t("answerClarification")
        : busy
          ? t("submitting")
          : t("submit"),
    reviewCommentsPlaceholder: t("reviewCommentsPlaceholder"),
    formInstructions: nodeQuestionAgent
      ? t("flowNodeQuestionInstructions", { agent: nodeQuestionAgent })
      : kind === "agent_question"
        ? t("agentQuestionInstructions")
        : t("formInstructions"),
    formCustomPlaceholder: t("formCustomPlaceholder"),
    jsonFieldParsed: t("jsonFieldParsed"),
    jsonFieldPlainText: t("jsonFieldPlainText"),
    reviewOpenCount: t("reviewOpenCount"),
    reviewOutdatedCount: t("reviewOutdatedCount"),
    reviewLoopChip: t("reviewLoopChip"),
    reviewApproveOpenWarn: t("reviewApproveOpenWarn"),
    reviewReworkExhausted: t("reviewReworkExhausted"),
    infraRecoveryRetry: t("infraRecoveryRetry"),
    infraRecoveryAbandon: t("infraRecoveryAbandon"),
    budgetBreachTitle: t("budgetBreachTitle"),
    budgetNewCeiling: t("budgetNewCeiling"),
    budgetRaiseResume: t("budgetRaiseResume"),
    budgetRestart: t("budgetRestart"),
    budgetPark: t("budgetPark"),
    budgetAbandon: t("budgetAbandon"),
    budgetDropWorkspace: t("budgetDropWorkspace"),
    budgetParkModeSnapshot: t("budgetParkModeSnapshot"),
    budgetParkModeExport: t("budgetParkModeExport"),
    budgetParkBranchName: t("budgetParkBranchName"),
    budgetParkBranchPlaceholder: t("budgetParkBranchPlaceholder"),
    budgetProgressLabel: t("budgetProgressLabel"),
    budgetProgressBudget: t("budgetProgressBudget"),
    budgetProgressNodes: t("budgetProgressNodes"),
    budgetProgressDiff: t("budgetProgressDiff"),
    budgetProgressGates: t("budgetProgressGates"),
    budgetProgressWallclock: t("budgetProgressWallclock"),
    budgetProgressResumes: t("budgetProgressResumes"),
    budgetProgressNoData: t("budgetProgressNoData"),
    budgetClaimStage: t("budgetClaimStage"),
    "budgetClaimStage.claimed": t("budgetClaimStageLabels.claimed"),
    "budgetClaimStage.preserving": t("budgetClaimStageLabels.preserving"),
    "budgetClaimStage.terminalized": t("budgetClaimStageLabels.terminalized"),
    "budgetClaimStage.failed": t("budgetClaimStageLabels.failed"),
    "budgetClaimStage.relaunch_failed": t(
      "budgetClaimStageLabels.relaunch_failed",
    ),
    budgetBreachSummary: t("budgetBreachSummary"),
    "budgetScope.run": t("budgetScope.run"),
    "budgetScope.task": t("budgetScope.task"),
    "budgetScope.tree": t("budgetScope.tree"),
    "budgetMeter.tokens": t("budgetMeter.tokens"),
    "budgetMeter.failures": t("budgetMeter.failures"),
    "budgetMeter.wallclock": t("budgetMeter.wallclock"),
    hookTripTitle: t("hookTripTitle"),
    hookTripSummary: t("hookTripSummary"),
    "hookTripRule.repetition": t("hookTripRule.repetition"),
    hookTripDiagnostics: t("hookTripDiagnostics"),
    hookTripDiagnosticDetails: t("hookTripDiagnosticDetails"),
    "hookTripRule.no_progress": t("hookTripRule.no_progress"),
    "hookTripRule.capability_guard": t("hookTripRule.capability_guard"),
    hookTripToolCall: t("hookTripToolCall"),
    hookTripResume: t("hookTripResume"),
    hookTripAbort: t("hookTripAbort"),
    consensusTitle: t("consensusTitle"),
    consensusRound: t("consensusRound"),
    consensusDrafts: t("consensusDrafts"),
    consensusDisagreements: t("consensusDisagreements"),
    consensusNoDisagreements: t("consensusNoDisagreements"),
    consensusDebateLog: t("consensusDebateLog"),
    consensusDraftFallback: t("consensusDraftFallback"),
    consensusPickDraft: t("consensusPickDraft"),
    consensusPartial: t("consensusPartial"),
    consensusTechnicalFailures: t("consensusTechnicalFailures"),
    consensusDownloadDraft: t("consensusDownloadDraft"),
    consensusDownloadDraftAria: t("consensusDownloadDraftAria"),
    consensusDownloadDebate: t("consensusDownloadDebate"),
    consensusUnavailable: t("consensusUnavailable"),
    consensusUnavailableReason: t("consensusUnavailableReason"),
    consensusExcerptOmitted: t("consensusExcerptOmitted"),
    consensusDraftExcerptAria: t("consensusDraftExcerptAria"),
    consensusDebateExcerptAria: t("consensusDebateExcerptAria"),
    consensusTechnicalFailureRow: t("consensusTechnicalFailureRow"),
    consensusTechnicalFailureTarget: t("consensusTechnicalFailureTarget"),
    consensusTechnicalDiagnostic: t("consensusTechnicalDiagnostic"),
    "consensusPartialCause.output_cap_exceeded": t(
      "consensusPartialCause.output_cap_exceeded",
    ),
    "consensusPartialCause.max_tokens": t("consensusPartialCause.max_tokens"),
    "consensusPartialCause.max_turn_requests": t(
      "consensusPartialCause.max_turn_requests",
    ),
    "consensusPartialCause.refusal": t("consensusPartialCause.refusal"),
    "consensusPartialCause.cancelled": t("consensusPartialCause.cancelled"),
    "consensusPartialCause.host_failure": t(
      "consensusPartialCause.host_failure",
    ),
    "consensusPartialCause.unknown": t("consensusPartialCause.unknown"),
    "consensusTechnicalCode.invalid_json": t(
      "consensusTechnicalCode.invalid_json",
    ),
    "consensusTechnicalCode.invalid_schema": t(
      "consensusTechnicalCode.invalid_schema",
    ),
    "consensusTechnicalCode.missing_axes": t(
      "consensusTechnicalCode.missing_axes",
    ),
    "consensusTechnicalCode.unknown_axes": t(
      "consensusTechnicalCode.unknown_axes",
    ),
    "consensusTechnicalCode.empty_disagreement": t(
      "consensusTechnicalCode.empty_disagreement",
    ),
    "consensusTechnicalCode.output_cap_exceeded": t(
      "consensusTechnicalCode.output_cap_exceeded",
    ),
    "consensusTechnicalCode.target_missing": t(
      "consensusTechnicalCode.target_missing",
    ),
    "consensusTechnicalCode.EXECUTOR_UNAVAILABLE": t(
      "consensusTechnicalCode.EXECUTOR_UNAVAILABLE",
    ),
    "consensusTechnicalCode.ACP_PROTOCOL": t(
      "consensusTechnicalCode.ACP_PROTOCOL",
    ),
    "consensusTechnicalCode.CRASH": t("consensusTechnicalCode.CRASH"),
    "consensusTechnicalCode.other": t("consensusTechnicalCode.other"),
    "consensusEscalation.technical_only": t(
      "consensusEscalation.technical_only",
    ),
    "consensusEscalation.rounds_exhausted": t(
      "consensusEscalation.rounds_exhausted",
    ),
    "consensusEscalation.single_pass": t("consensusEscalation.single_pass"),
    consensusResolutionLabel: t("consensusResolutionLabel"),
    consensusResolutionPlaceholder: t("consensusResolutionPlaceholder"),
    consensusProvideResolution: t("consensusProvideResolution"),
    consensusRerunRound: t("consensusRerunRound"),
    consensusAbort: t("consensusAbort"),
    planDecisionTitle: t("planDecisionTitle"),
    planDecisionRecommendation: t("planDecisionRecommendation"),
    planDecisionBlocking: t("planDecisionBlocking"),
    planDecisionPosition: t("planDecisionPosition"),
    planDecisionPros: t("planDecisionPros"),
    planDecisionCons: t("planDecisionCons"),
    planDecisionSubmit: busy ? t("submitting") : t("planDecisionSubmit"),
    planDecisionSelected: t("planDecisionSelected"),
    planDecisionChoose: t("planDecisionChoose"),
    planReviewAssumptions: t("planReviewAssumptions"),
    planReviewAssumptionsHint: t("planReviewAssumptionsHint"),
    planReviewAssumptionImpact: t("planReviewAssumptionImpact"),
    planReviewApprovalBlocked: t("planReviewApprovalBlocked"),
    planReviewNextStepTitle: t("planReviewNextStepTitle"),
    planReviewDecisionsProgress: t("planReviewDecisionsProgress"),
    planReviewDecisionsAfter: t("planReviewDecisionsAfter"),
    planReviewDecisionAnswered: t("planReviewDecisionAnswered"),
    planReviewDecisionCarried: t("planReviewDecisionCarried"),
    planReviewDecisionsResolvedTitle: t("planReviewDecisionsResolvedTitle"),
    planReviewDecisionsResolved: t("planReviewDecisionsResolved"),
    planReviewNoDecisions: t("planReviewNoDecisions"),
    planReviewDocumentTitle: t("planReviewDocumentTitle"),
    planReviewDocumentSections: t("planReviewDocumentSections"),
    planReviewDocumentExpand: t("planReviewDocumentExpand"),
    planReviewDocumentCollapse: t("planReviewDocumentCollapse"),
    planReviewDocumentDownload: t("planReviewDocumentDownload"),
    planReviewDocumentLoading: t("planReviewDocumentLoading"),
    planReviewDocumentRestricted: t("planReviewDocumentRestricted"),
    planReviewDocumentUnavailable: t("planReviewDocumentUnavailable"),
    planReviewDocumentClipped: t("planReviewDocumentClipped"),
  };

  const specialized =
    kind === "budget_breach" ||
    kind === "infra_recovery" ||
    kind === "hook_trip" ||
    kind === "node_interrupt" ||
    kind === "decision_request" ||
    reviewSchema !== null ||
    consensusHitl !== null;
  const decisionControls = (
    <HitlDecisionControls
      availableOptions={availableOptions}
      budgetBranchName={budgetBranchName}
      budgetCeiling={budgetCeiling}
      budgetDropWorkspace={budgetDropWorkspace}
      budgetParkMode={budgetParkMode}
      budgetProgress={budgetProgress}
      canReadRepoFiles={canReadRepoFiles}
      claimStage={claimStage}
      comments={comments}
      compact={compact}
      criticality={criticality}
      disabled={disabled || isStored}
      error={isStored ? null : error}
      formValues={formValues}
      jsonValue={json}
      kind={kind}
      labels={labels}
      nodeInterrupt={nodeInterrupt}
      options={options}
      pendingPlanDecisionIds={pendingPlanDecisionIds}
      planDecisionPosition={planDecisionPosition}
      reviewCounts={reviewCounts}
      reviewSchema={reviewSchema}
      reworkControls={
        reviewSchema && (reviewSchema.workspacePolicies?.length ?? 0) > 1 ? (
          <ReworkPolicyPickers
            allowedWorkspacePolicies={
              reviewSchema.workspacePolicies as WorkspacePolicy[]
            }
            disabled={disabled || isStored}
            sessionPolicy="new_session"
            showSessionPicker={false}
            targetNodeId={
              (reviewSchema.reworkTargets?.length ?? 0) === 1
                ? (reviewSchema.reworkTargets?.[0] ?? "")
                : ""
            }
            workspacePolicy={
              selectedWorkspacePolicyState?.requestKey === requestKey &&
              (reviewSchema.workspacePolicies as WorkspacePolicy[]).includes(
                selectedWorkspacePolicyState.policy,
              )
                ? selectedWorkspacePolicyState.policy
                : ((reviewSchema.workspacePolicies?.[0] ??
                    "keep") as WorkspacePolicy)
            }
            onWorkspacePolicyChange={(policy) =>
              setSelectedWorkspacePolicyState({ requestKey, policy })
            }
          />
        ) : undefined
      }
      runId={runId}
      schema={schema}
      onBudgetAbandon={handleBudgetAbandon}
      onBudgetBranchNameChange={setBudgetBranchName}
      onBudgetCeilingChange={setBudgetCeiling}
      onBudgetDropWorkspaceChange={setBudgetDropWorkspace}
      onBudgetPark={handleBudgetPark}
      onBudgetParkModeChange={setBudgetParkMode}
      onBudgetRaise={handleBudgetRaise}
      onBudgetRestart={() => void handleBudgetRestart()}
      onCommentsChange={setComments}
      onDecision={handleDecision}
      onFormFieldChange={handleFormFieldChange}
      onJsonChange={setJson}
      onNodeInterrupt={(payload) => void post(payload)}
      onOption={(optionId) => void post({ optionId })}
      onSendBack={handleSendBack}
      onSubmitForm={submitForm}
      onSubmitJson={submitJson}
    />
  );
  const operationStatus = responseInProgress ? (
    <HitlResponseStatus
      detail={t("hitlResponseInProgressHint")}
      slow={responseSlow}
      slowText={t("operationTakingLonger")}
      title={t("hitlResponseInProgress")}
    />
  ) : null;

  if (isStored) {
    const answerStatus = nodeQuestionAgent
      ? "flowNodeAnswerAccepted"
      : currentAnswer?.completed
        ? "answerRecorded"
        : "answerSaved";
    const savedOption =
      retryPayload && "optionId" in retryPayload
        ? options.find((option) => option.optionId === retryPayload.optionId)
        : undefined;
    const validPayload =
      retryPayload !== null &&
      (kind !== "permission" || savedOption !== undefined);
    const reconciling =
      currentAnswer?.reconciling && answerState !== "answer_stored";

    return (
      <>
        <span aria-live="polite" className="sr-only">
          {t(answerStatus)}
        </span>
        {operationStatus}
        <div
          aria-busy={responseInProgress}
          className="grid gap-2 rounded-lg border border-line bg-ivory p-3"
          data-testid={
            currentAnswer?.completed
              ? "hitl-answer-recorded"
              : "hitl-answer-stored"
          }
        >
          {refusal?.requestKey === requestKey &&
          isStoredAnswerDeliveryReason(refusal.reason) ? null : (
            <p className="text-sm text-ink-2">{t(answerStatus)}</p>
          )}
          {answerAttribution?.answeredVia === "personal_token" ? (
            <p className="text-sm text-mute" title={answerAttribution.tokenLabel}>{tAsk("viaToken")}</p>
          ) : null}
          {additionalNote ? <p className="whitespace-pre-wrap text-sm text-ink-2">{additionalNote}</p> : null}
          {savedOption ? (
            <p className="font-semibold text-ink">
              {permissionOptionLabel(savedOption, labels)}
            </p>
          ) : null}
          {retryPayload && "response" in retryPayload ? (
            <div>
              <p className="mb-1 text-xs font-semibold text-ink-2">
                {t("savedResponse")}
              </p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-paper p-2 text-xs text-ink-2">
                {typeof retryPayload.response === "string"
                  ? retryPayload.response
                  : JSON.stringify(retryPayload.response, null, 2)}
              </pre>
            </div>
          ) : null}
          {!validPayload && !reconciling ? (
            <p className="text-xs text-mute" role="status">
              {retryPayload && "optionId" in retryPayload
                ? t("savedInvalidOption")
                : t("savedNoReplay")}
            </p>
          ) : null}
          {error ? (
            <p className="text-sm text-danger" role="alert">
              {error}
            </p>
          ) : null}
          {diagnostic ? (
            <p className="text-xs text-mute">
              {t("errorDiagnostic")}: <code>{diagnostic}</code>
            </p>
          ) : null}
          {specialized ? decisionControls : null}
          <div className="flex gap-2">
            {canAct &&
            validPayload &&
            !nodeQuestionAgent &&
            !reconciling &&
            !sessionEnded ? (
              <Button
                ref={storedActionRef}
                isDisabled={busy || pending}
                size="sm"
                type="button"
                variant="primary"
                onClick={() =>
                  void post(retryPayload as Record<string, unknown>)
                }
              >
                <ArrowPathIcon aria-hidden="true" className="size-4" />
                {t("retryDelivery")}
              </Button>
            ) : null}
            {reconciling ? (
              <Button
                ref={storedActionRef}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => router.refresh()}
              >
                <ArrowPathIcon aria-hidden="true" className="size-4" />
                {t("refreshAnswer")}
              </Button>
            ) : null}
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <span aria-live="polite" className="sr-only" />
      <div aria-busy={responseInProgress} className="grid gap-3">
        {operationStatus}
        {decisionControls}
        {diagnostic ? (
          <p className="text-xs text-mute">
            {t("errorDiagnostic")}: <code>{diagnostic}</code>
          </p>
        ) : null}
      </div>
      {budgetRestartPreview ? (
        <ConfirmDialog
          body={t("budgetRestartPreviewHint")}
          busy={busy}
          cancelLabel={t("reviewPreviewCancel")}
          testId="budget-restart-preview"
          title={t("budgetRestartPreviewTitle")}
          titleId="budget-restart-preview-title"
          onClose={() => setBudgetRestartPreview(null)}
        >
          <div className="grid gap-3">
            <p className="font-semibold">{budgetRestartPreview.title}</p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              <dt>{t("budgetRestartPreviewRevision")}</dt>
              <dd>{budgetRestartPreview.request.expectedTaskRevision}</dd>
              <dt>
                {t(
                  budgetRestartPreview.request.agentId
                    ? "budgetRestartPreviewAgent"
                    : "budgetRestartPreviewFlow",
                )}
              </dt>
              <dd>{budgetRestartPreview.flowName}</dd>
              <dt>{t("budgetRestartPreviewTargetRevision")}</dt>
              <dd>{budgetRestartPreview.targetRevision}</dd>
              <dt>{t("budgetRestartPreviewRunner")}</dt>
              <dd>{budgetRestartPreview.runnerLabel}</dd>
              <dt>{t("budgetRestartPreviewDelivery")}</dt>
              <dd>
                {t(
                  budgetRestartPreview.settings.deliveryPolicy.strategy ===
                    "pull_request"
                    ? "budgetRestartDeliveryPr"
                    : budgetRestartPreview.settings.deliveryPolicy.strategy ===
                        "merge"
                      ? "budgetRestartDeliveryMerge"
                      : "budgetRestartDeliveryNone",
                )}
              </dd>
              <dt>{t("budgetRestartPreviewPolicy")}</dt>
              <dd>
                {t(
                  `budgetRestartPreset.${budgetRestartPreview.settings.executionPolicy.preset}`,
                )}
              </dd>
              <dt>{t("budgetRestartPreviewPromotion")}</dt>
              <dd>
                {t(
                  budgetRestartPreview.settings.autoPromote
                    ? "budgetRestartYes"
                    : "budgetRestartNo",
                )}
              </dd>
              <dt>{t("budgetRestartPreviewBrain")}</dt>
              <dd>
                {t(
                  budgetRestartPreview.settings.brainContext === null
                    ? "budgetRestartInherit"
                    : budgetRestartPreview.settings.brainContext
                      ? "budgetRestartYes"
                      : "budgetRestartNo",
                )}
              </dd>
              {budgetRestartPreview.settings.workspace !== "none" ? (
                <>
                  <dt>{t("budgetRestartPreviewBranch")}</dt>
                  <dd>{budgetRestartPreview.settings.targetBranch}</dd>
                </>
              ) : null}
            </dl>
            <pre className="max-h-64 overflow-auto rounded-lg border border-line bg-ivory p-3 whitespace-pre-wrap text-sm">
              {budgetRestartPreview.prompt}
            </pre>
            <details>
              <summary>{t("budgetRestartPreviewOverrides")}</summary>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs">
                {JSON.stringify(
                  budgetRestartPreview.settings.executionPolicy.overrides,
                  null,
                  2,
                )}
              </pre>
            </details>
            <Button
              data-testid="budget-restart-preview-confirm"
              isDisabled={busy}
              onPress={() => {
                const restartLaunch = budgetRestartPreview.request;

                setBudgetRestartPreview(null);
                void post({ optionId: "restart", restartLaunch });
              }}
            >
              {t("budgetRestartPreviewConfirm")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
      {pendingReviewRework ? (
        <ConfirmDialog
          body={t("reviewPreviewBody", {
            source: pendingReviewRework.preview.reviewSource.baseCommit,
            target: pendingReviewRework.preview.feedback.target.nodeId,
            threads: pendingReviewRework.preview.feedback.openThreadIds.length,
            resolved: pendingReviewRework.preview.feedback.resolvedThreadCount,
            chat: pendingReviewRework.preview.feedback.gateChatMessageCount,
          })}
          busy={busy}
          cancelLabel={t("reviewPreviewCancel")}
          testId="review-feedback-preview"
          title={t("reviewPreviewTitle")}
          titleId="review-feedback-preview-title"
          onClose={() => setPendingReviewRework(null)}
        >
          <div className="grid gap-3">
            <pre className="max-h-64 overflow-auto rounded-lg border border-line bg-ivory p-3 whitespace-pre-wrap font-mono text-[11px] leading-[1.5] text-ink-2">
              {pendingReviewRework.preview.feedback.payload}
            </pre>
            {(() => {
              const target = pendingReviewRework.preview.reworkTargets?.find(
                (item) =>
                  item.targetNodeId ===
                  pendingReviewRework.preview.feedback.target.nodeId,
              );
              const allowed =
                target?.allowedWorkspacePolicies ??
                ((reviewSchema?.workspacePolicies ?? [
                  pendingReviewRework.workspacePolicy,
                ]) as WorkspacePolicy[]);

              return (
                <ReworkPolicyPickers
                  allowedWorkspacePolicies={allowed}
                  disabled={busy}
                  sessionPolicy={pendingReviewRework.sessionPolicy}
                  showSessionPicker={Boolean(target)}
                  targetNodeId={
                    pendingReviewRework.preview.feedback.target.nodeId
                  }
                  targetPreview={target}
                  workspacePolicy={pendingReviewRework.workspacePolicy}
                  onSessionPolicyChange={handlePreviewSessionChange}
                  onWorkspacePolicyChange={handlePreviewWorkspaceChange}
                />
              );
            })()}
            {previewError ? (
              <p
                className="text-xs text-danger"
                data-testid="review-feedback-preview-error"
                role="alert"
              >
                {previewError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-2">
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => {
                  setPreviewError(null);
                  setPendingReviewRework(null);
                }}
              >
                {t("reviewPreviewCancel")}
              </Button>
              <Button
                data-testid="review-feedback-preview-confirm"
                disabled={busy}
                size="sm"
                type="button"
                variant={
                  pendingReviewRework.workspacePolicy !== "keep"
                    ? "danger-soft"
                    : "primary"
                }
                onClick={confirmReviewRework}
              >
                {pendingReviewRework.workspacePolicy !== "keep"
                  ? t("reviewPreviewConfirmDestructive")
                  : t("reviewPreviewConfirm")}
              </Button>
            </div>
          </div>
        </ConfirmDialog>
      ) : null}
      {confirmingBudgetAbandon ? (
        <ConfirmDialog
          body={t("budgetDropConfirm")}
          busy={busy}
          cancelLabel={t("cancel")}
          testId="budget-drop-confirm"
          title={t("budgetDropConfirmTitle")}
          titleId="budget-drop-confirm-title"
          onClose={() => setConfirmingBudgetAbandon(false)}
        >
          <div className="flex items-center justify-end gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setConfirmingBudgetAbandon(false)}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="budget-drop-confirm-submit"
              disabled={busy}
              size="sm"
              type="button"
              variant="danger-soft"
              onClick={confirmBudgetAbandon}
            >
              {t("budgetAbandon")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
