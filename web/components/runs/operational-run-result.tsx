"use client";

import type { OperationalOutcome } from "@/lib/run-results/operational-types";
import type { ReactElement, ReactNode } from "react";

import { ArrowPathIcon, CheckIcon } from "@heroicons/react/24/outline";
import { useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";

import { WorkspaceIntegrityNotice } from "./workspace-integrity-notice";

import { operationalSafeReasonMessageKey } from "@/lib/agents/operational-reason-presenter";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { useIsClient } from "@/lib/use-is-client";
import { Button } from "@/components/ui/button";
import { useFeedback } from "@/components/feedback/feedback-provider";

function useOperationalAction(runId: string) {
  const t = useTranslations("operationalAgents");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const feedback = useFeedback();
  const [busy, setBusy] = useState(false);
  const [isRefreshing, startRefresh] = useTransition();
  const inFlightRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const actionsDisabled = !useIsClient() || busy || isRefreshing;

  async function mutate(
    path: "acknowledge" | "cleanup/retry" | "continuation/retry",
    body: Record<string, string | number>,
    successMessage: string,
    triggerRef?: { current: HTMLButtonElement | null },
  ): Promise<void> {
    if (inFlightRef.current || actionsDisabled) return;
    inFlightRef.current = true;
    const mutationId = `operational:${runId}:${path}:${crypto.randomUUID()}`;

    setBusy(true);
    setActionError(null);
    try {
      const response = await fetch(
        `/api/runs/${encodeURIComponent(runId)}/operational/${path}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );

      if (!response.ok) {
        const error = await readApiErrorBody(response);
        const stale = error?.details?.reason === "agent_continuation_attention_stale";
        const msg = stale
          ? t("continuationStale")
          : error?.details?.reason === "operational_revision_stale"
            ? t("actionFailed")
            : apiErrorText(error, tApiErrors);

        setActionError(msg);
        feedback.error({
          message: msg,
          mutationId,
        });
        if (stale) startRefresh(() => router.refresh());
        requestAnimationFrame(() => triggerRef?.current?.focus());

        return;
      }
      feedback.success({ message: successMessage, mutationId });
      startRefresh(() => router.refresh());
    } catch {
      const msg = t("connectionFailed");
      setActionError(msg);
      feedback.error({ message: msg, mutationId });
      requestAnimationFrame(() => triggerRef?.current?.focus());
    } finally {
      inFlightRef.current = false;
      setBusy(false);
    }
  }

  return { mutate, actionsDisabled, actionError };
}

type ContinuationAttention = NonNullable<OperationalOutcome["continuationAttention"]>;

function ContinuationGuidance({ attention }: { attention: ContinuationAttention }): ReactElement {
  const t = useTranslations("operationalAgents");

  return (
    <div className="my-3 space-y-2">
      <p>{t("continuationGuidance")}</p>
      <details>
        <summary>{t("continuationDetails")}</summary>
        <dl className="my-2 space-y-1 text-sm">
          <dt>{t("continuationCause")}</dt>
          <dd className="break-words font-mono">{attention.reason}</dd>
          <dt>{t("continuationBlocker")}</dt>
          <dd className="break-words font-mono">
            {attention.blockedReason}
          </dd>
          <dt>{t("continuationEpoch")}</dt>
          <dd>{attention.assignmentEpoch}</dd>
        </dl>
      </details>
    </div>
  );
}

function ContinuationRetry({
  attention,
  action,
}: {
  attention: ContinuationAttention;
  action: ReturnType<typeof useOperationalAction>;
}): ReactElement {
  const t = useTranslations("operationalAgents");
  const { actionsDisabled, mutate } = action;
  const continuationRetryRef = useRef<HTMLButtonElement | null>(null);

  return (
    <Button
      ref={continuationRetryRef}
      className="mt-3"
      isDisabled={actionsDisabled}
      size="sm"
      variant="secondary"
      onClick={() =>
        void mutate(
          "continuation/retry",
          { observation: attention.observation },
          t("continuationScheduled"),
          continuationRetryRef,
        )
      }
    >
      <ArrowPathIcon aria-hidden="true" className="size-4" />
      {t("continuationRecheck")}
    </Button>
  );
}

export function PrimaryContinuationNotice({
  runId,
  attention,
  canAct,
}: {
  runId: string;
  attention: ContinuationAttention;
  canAct: boolean;
}): ReactElement {
  const t = useTranslations("operationalAgents");
  const action = useOperationalAction(runId);
  const { actionError } = action;

  return (
    <section className="mb-4 rounded-xl border border-line bg-paper p-5">
      <h2 className="text-lg font-semibold">{t("continuationAttention")}</h2>
      <ContinuationGuidance attention={attention} />
      {canAct ? <ContinuationRetry action={action} attention={attention} /> : null}
      {actionError ? (
        <p className="mt-2 text-sm text-danger" role="alert">
          {actionError}
        </p>
      ) : null}
    </section>
  );
}

export function OperationalRunResult({
  runId,
  outcome,
  canAct,
  canReadEvidence,
  isGlobalAdmin = false,
}: {
  runId: string;
  outcome: OperationalOutcome;
  canAct: boolean;
  canReadEvidence?: boolean;
  isGlobalAdmin?: boolean;
}): ReactElement {
  const showEvidence = canReadEvidence ?? canAct;
  const t = useTranslations("operationalAgents");
  const action = useOperationalAction(runId);
  const { mutate, actionsDisabled, actionError } = action;
  const ackFailureRef = useRef<HTMLButtonElement | null>(null);
  const ackCleanupRef = useRef<HTMLButtonElement | null>(null);
  const retryCleanupRef = useRef<HTMLButtonElement | null>(null);
  const attention = outcome.continuationAttention;

  return (
    <section
      aria-label={t("title")}
      className="rounded-xl border border-line bg-paper p-5"
      data-testid="operational-result"
    >
      <OperationalOutcomeDetails
        cleanupNotice={
          outcome.cleanupIntegrityLimit ? (
            <WorkspaceIntegrityNotice
              isGlobalAdmin={isGlobalAdmin}
              limit={outcome.cleanupIntegrityLimit}
              runId={runId}
            />
          ) : null
        }
        executionNotices={
          <OperationalExecutionIntegrityNotices
            isGlobalAdmin={isGlobalAdmin}
            outcome={outcome}
            runId={runId}
          />
        }
        outcome={outcome}
      />
      {canAct && attention ? (
        <ContinuationRetry action={action} attention={attention} />
      ) : null}
      {actionError ? (
        <p className="mt-2 text-sm text-danger" role="alert">
          {actionError}
        </p>
      ) : null}
      {showEvidence && outcome.cleanup?.evidenceIds.length ? (
        <details data-testid="operational-diagnostic-evidence">
          <summary>{t("evidence")}</summary>
          <ul>
            {outcome.cleanup.evidenceIds.map((id) => (
              <li key={id}>
                <a
                  href={`/api/runs/${encodeURIComponent(runId)}/runtime-objects/${encodeURIComponent(id)}/content`}
                >
                  {id}
                </a>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {canAct && outcome.state === "terminal" ? (
        <div className="mt-3 flex gap-3">
          {!outcome.successful && outcome.effectiveOutcome !== "cancelled" ? (
            <Button
              ref={ackFailureRef}
              isDisabled={actionsDisabled}
              size="sm"
              variant="secondary"
              onClick={() =>
                void mutate(
                  "acknowledge",
                  {
                    reason: "operation_failure",
                    revision: 1,
                  },
                  t("operationAcknowledged"),
                  ackFailureRef,
                )
              }
            >
              <CheckIcon aria-hidden="true" className="size-4" />
              {t("acknowledge")}
            </Button>
          ) : null}
          {outcome.cleanup?.state === "exhausted" ? (
            <>
              <Button
                ref={ackCleanupRef}
                isDisabled={actionsDisabled}
                size="sm"
                variant="secondary"
                onClick={() =>
                  void mutate(
                    "acknowledge",
                    {
                      reason: "cleanup_failure",
                      revision: outcome.cleanup!.revision,
                    },
                    t("cleanupAcknowledged"),
                    ackCleanupRef,
                  )
                }
              >
                <CheckIcon aria-hidden="true" className="size-4" />
                {t("acknowledgeCleanup")}
              </Button>
              <Button
                ref={retryCleanupRef}
                isDisabled={actionsDisabled}
                size="sm"
                variant="secondary"
                onClick={() =>
                  void mutate(
                    "cleanup/retry",
                    {
                      expectedRevision: outcome.cleanup!.revision,
                    },
                    t("cleanupScheduled"),
                    retryCleanupRef,
                  )
                }
              >
                <ArrowPathIcon aria-hidden="true" className="size-4" />
                {t("retryCleanup")}
              </Button>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function OperationalExecutionIntegrityNotices({
  outcome,
  runId,
  isGlobalAdmin,
}: {
  outcome: OperationalOutcome;
  runId: string;
  isGlobalAdmin: boolean;
}): ReactElement {
  return (
    <>
      {[
        outcome.continuationAttention?.integrityLimit,
        outcome.infrastructureFailure?.integrityLimit,
        outcome.integrityLimit,
      ].map((limit, index) =>
        limit ? (
          <WorkspaceIntegrityNotice
            key={index}
            isGlobalAdmin={isGlobalAdmin}
            limit={limit}
            runId={runId}
          />
        ) : null,
      )}
    </>
  );
}

/** Read-only operational projection; evidence and actions keep their separate grants. */
export function OperationalOutcomeDetails({
  outcome,
  executionNotices,
  cleanupNotice,
}: {
  outcome: OperationalOutcome;
  executionNotices?: ReactNode;
  cleanupNotice?: ReactNode;
}): ReactElement {
  const t = useTranslations("operationalAgents");
  const reported = outcome.reportedResult;
  const attention = outcome.continuationAttention;
  const executionFailed =
    outcome.validation === "unchecked" &&
    outcome.reasonCodes.includes("operational_execution_failed");
  const integrityRefused = outcome.reasonCodes.some(
    (reason) =>
      reason === "operational_integrity_refused" ||
      reason === "operational_legacy_baseline_unverifiable",
  );

  return (
    <>
      <h2 className="text-lg font-semibold">{t("title")}</h2>
      <p data-testid="operational-outcome" role="status">
        {t(
          attention
            ? "continuationAttention"
            : (outcome.effectiveOutcome ?? "pending"),
        )}
      </p>
      {outcome.selectedHost || outcome.workspaceProfile ? (
        <dl className="my-2 flex flex-wrap gap-x-6 gap-y-1 text-sm text-mute">
          {outcome.selectedHost ? (
            <div data-testid="operational-execution-host">
              <dt className="inline font-medium">{t("executionHost")}: </dt>
              <dd className="inline">{outcome.selectedHost.displayName}</dd>
            </div>
          ) : null}
          {outcome.workspaceProfile ? (
            <div data-testid="operational-workspace-profile">
              <dt className="inline font-medium">{t("workspaceProfile")}: </dt>
              <dd className="inline">
                {t(`profile.${outcome.workspaceProfile}`)}
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {outcome.state === "pending" && outcome.preparationStage ? (
        <p className="text-sm text-mute" data-testid="operational-preparation-stage">
          {t(`preparationStage.${outcome.preparationStage}`)}
        </p>
      ) : null}
      {executionNotices}
      {attention ? (
        <ContinuationGuidance attention={attention} />
      ) : reported ? (
        <>
          <p>{reported.summary}</p>
          {outcome.successful && reported.counts.attempted === 0 ? (
            <p>{t("zeroWork")}</p>
          ) : null}
          <dl className="flex flex-wrap gap-4">
            {Object.entries(reported.counts).map(([key, count]) => (
              <div key={key}>
                <dt>{t(`counts.${key}`)}</dt>
                <dd>{count}</dd>
              </div>
            ))}
          </dl>
          <ul>
            {reported.references.map((reference) => (
              <li key={`${reference.kind}:${reference.id}`}>
                {outcome.referenceLinks.some(
                  (link) =>
                    link.kind === reference.kind && link.id === reference.id,
                ) ? (
                  <a
                    href={
                      outcome.referenceLinks.find(
                        (link) =>
                          link.kind === reference.kind &&
                          link.id === reference.id,
                      )!.href
                    }
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    {reference.id}
                  </a>
                ) : (
                  reference.id
                )}{" "}
                · {t(reference.state)}
              </li>
            ))}
          </ul>
          {reported.diagnostics.map((diagnostic, index) => (
            <div
              key={`${diagnostic.code}:${index}`}
              className="my-2 rounded border border-line p-3"
            >
              <p>
                {diagnostic.code}
                {diagnostic.httpStatus
                  ? ` · HTTP ${diagnostic.httpStatus}`
                  : ""}
                : {diagnostic.message}
              </p>
              <p>
                {t("remediation")}: {diagnostic.remediation}
              </p>
            </div>
          ))}
        </>
      ) : outcome.infrastructureFailure ? (
        <div className="my-3 space-y-2" role="status">
          <p>{t("preparationFailed")}</p>
          <p>{t("preparationRemediation")}</p>
          <details>
            <summary>{t("preparationDetails")}</summary>
            <pre className="overflow-auto whitespace-pre-wrap text-sm">
              {JSON.stringify(outcome.infrastructureFailure, null, 2)}
            </pre>
          </details>
        </div>
      ) : integrityRefused ? (
        <div className="my-3 space-y-2">
          <p>{t("continuationRefused")}</p>
          <p>{t("continuationRefusedGuidance")}</p>
        </div>
      ) : executionFailed ? (
        <p>{t("executionFailed")}</p>
      ) : (
        <p>
          {t(outcome.state === "pending" ? "awaitingResult" : "invalidResult")}
        </p>
      )}
      {outcome.validationDiagnostics?.length ? (
        <div aria-label={t("validation.title")} className="my-3 space-y-3">
          <h3 className="font-semibold">{t("validation.title")}</h3>
          {outcome.validationDiagnostics.map((diagnostic, index) => (
            <div
              key={`${diagnostic.code}:${diagnostic.path}:${index}`}
              className="rounded border border-line p-3"
            >
              <p>{t(`validation.rules.${diagnostic.code}.message`)}</p>
              <p>
                {t("validation.field")}: <code>{diagnostic.path}</code>
              </p>
              <p>
                {t("remediation")}:{" "}
                {t(`validation.rules.${diagnostic.code}.remediation`)}
              </p>
            </div>
          ))}
        </div>
      ) : null}
      {!outcome.successful &&
      !outcome.infrastructureFailure &&
      outcome.reasonCodes.length ? (
        <div className="my-2 space-y-1 text-sm">
          <p className="font-medium">{t("reasons")}</p>
          <ul className="m-0 list-disc space-y-0.5 pl-4 text-mute">
            {[
              ...new Set(
                outcome.reasonCodes.map((code) => {
                  const safeKey = operationalSafeReasonMessageKey(code);

                  if (safeKey) return t(safeKey);
                  if (code === "operational_execution_failed") {
                    return t("executionFailed");
                  }
                  if (code === "schema_mismatch") return t("invalidResult");
                  if (code === "operational_legacy_baseline_unverifiable") {
                    return t("continuationRefused");
                  }

                  return t("unknownReason");
                }),
              ),
            ].map((reasonText) => (
              <li key={reasonText}>{reasonText}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <p data-testid="operational-integrity-verdict">
        {t("integrity")}: {t(`integrityState.${outcome.integrity}`)}
      </p>
      {outcome.integrity === "changed" ? (
        <p className="text-sm text-mute" data-testid="operational-integrity-guidance">
          {t(
            outcome.quarantined
              ? "integrityGuidance.changedQuarantined"
              : "integrityGuidance.changed",
          )}
        </p>
      ) : outcome.integrity === "indeterminate" ? (
        <p className="text-sm text-mute" data-testid="operational-integrity-guidance">
          {t("integrityGuidance.indeterminateNoQuarantine")}
        </p>
      ) : null}
      {outcome.cleanup ? (
        <div className="my-1 space-y-1 text-sm" data-testid="operational-cleanup-status">
          <p>
            {t("cleanup")}: {t(`cleanupState.${outcome.cleanup.state}`)}
          </p>
          {outcome.cleanup.errorCode &&
          outcome.cleanup.errorCode !== "operational_evidence_limit" ? (
            (() => {
              const cleanupReasonKey = operationalSafeReasonMessageKey(
                outcome.cleanup.errorCode,
              );

              return (
                <p className="text-mute">
                  {t(cleanupReasonKey ?? "unknownReason")}
                </p>
              );
            })()
          ) : null}
        </div>
      ) : null}
      {outcome.cleanup?.errorCode === "operational_evidence_limit" ? (
        <p>{t("cleanupEvidenceLimit")}</p>
      ) : null}
      {cleanupNotice}
    </>
  );
}
