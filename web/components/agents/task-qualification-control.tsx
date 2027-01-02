"use client";

import type { ReactElement } from "react";
import type {
  TaskQualificationSummary,
  TaskQualificationHistoryItem,
} from "@/lib/tasks/qualification-queries";
import type { ActivityPage } from "@/lib/agents/activity-queries";
import type { HumanAssessmentDraft } from "@/lib/tasks/human-assessment-schema";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { HumanAssessmentForm } from "@/components/agents/human-assessment-form";
import { TaskQualificationSourceFailureNotice } from "@/components/agents/task-qualification-source-failure-notice";

export type TaskQualificationExecutionContext = Readonly<{
  hostDisplayName: string | null;
  observedTarget: string | null;
  observedSha: string | null;
  driftDetected: boolean;
}>;

export function TaskQualificationControl({
  summary,
  taskId,
  slug,
  canAct,
  executionContext,
}: {
  summary: TaskQualificationSummary;
  taskId: string;
  slug: string;
  canAct: boolean;
  executionContext?: TaskQualificationExecutionContext | null;
}): ReactElement {
  const t = useTranslations("taskQualification");
  const launchT = useTranslations("launch");
  const router = useRouter();
  const [assessmentOpen, setAssessmentOpen] = useState(false);
  const [history, setHistory] =
    useState<ActivityPage<TaskQualificationHistoryItem> | null>(null);
  const [draft, setDraft] = useState<HumanAssessmentDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const historyInFlight = useRef(false);
  const historyAbortRef = useRef<AbortController | null>(null);
  const assessmentAbortRef = useRef<AbortController | null>(null);
  const viewEvidenceRef = useRef<HTMLButtonElement | null>(null);
  const humanAssessmentRef = useRef<HTMLButtonElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const endpoint = `/api/projects/${encodeURIComponent(slug)}/tasks/${encodeURIComponent(taskId)}`;

  useEffect(
    () => () => {
      historyAbortRef.current?.abort();
      historyAbortRef.current = null;
      assessmentAbortRef.current?.abort();
      assessmentAbortRef.current = null;
    },
    [],
  );

  const load = async (cursor?: string): Promise<void> => {
    if (busy || historyInFlight.current) return;
    historyAbortRef.current?.abort();
    const controller = new AbortController();

    historyAbortRef.current = controller;
    historyInFlight.current = true;
    setLoadingOlder(Boolean(cursor));
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(
        `${endpoint}/qualifications${cursor ? `?${new URLSearchParams({ cursor })}` : ""}`,
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(t(response.status === 403 ? "permission" : "loadError"));
        requestAnimationFrame(() => viewEvidenceRef.current?.focus());

        return;
      }
      const data =
        (await response.json()) as ActivityPage<TaskQualificationHistoryItem>;

      if (controller.signal.aborted) return;
      setHistory(data);
    } catch {
      if (controller.signal.aborted) return;
      setError(t("loadError"));
      requestAnimationFrame(() => viewEvidenceRef.current?.focus());
    } finally {
      if (historyAbortRef.current === controller) {
        historyAbortRef.current = null;
      }
      historyInFlight.current = false;
      if (!controller.signal.aborted) {
        setLoadingOlder(false);
        setBusy(false);
      }
    }
  };
  const openAssessment = async (): Promise<void> => {
    if (draft) {
      setAssessmentOpen(true);

      return;
    }
    assessmentAbortRef.current?.abort();
    const controller = new AbortController();

    assessmentAbortRef.current = controller;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${endpoint}/human-assessment`, {
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      if (!response.ok) {
        setError(t(response.status === 403 ? "permission" : "loadError"));
        requestAnimationFrame(() => humanAssessmentRef.current?.focus());

        return;
      }
      const data = (await response.json()) as HumanAssessmentDraft;

      if (controller.signal.aborted) return;
      setDraft(data);
      setAssessmentOpen(true);
    } catch {
      if (controller.signal.aborted) return;
      setError(t("loadError"));
      requestAnimationFrame(() => humanAssessmentRef.current?.focus());
    } finally {
      if (assessmentAbortRef.current === controller) {
        assessmentAbortRef.current = null;
      }
      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  };

  return (
    <section
      className="space-y-3 rounded-xl border border-line bg-paper p-4"
      data-testid="task-qualification"
    >
      <h2 className="font-semibold">{t("title")}</h2>
      <p className="text-sm">
        {t(`mode.${summary.mode}`)} ·{" "}
        {t(`decision.${summary.decision ?? "unassessed"}`)} ·{" "}
        {t(`freshness.${summary.freshness}`)}
      </p>
      <p className="text-xs text-mute">
        {t("revision", {
          input: summary.inputRevision,
          assessment: summary.qualificationRevision ?? 0,
        })}
      </p>
      {summary.candidate ? (
        <p className="text-sm" data-testid="task-qualification-candidate">
          {t(`publication.${summary.candidate.publicationState}`)}
        </p>
      ) : null}
      {summary.proposedRouting ? (
        <div
          className="space-y-1 rounded-lg border border-line-soft bg-ivory p-2.5 text-xs"
          data-testid="task-qualification-routing"
        >
          <p className="font-medium">
            {t(`routing.status.${summary.routingStatus ?? "proposed"}`)} ·{" "}
            {t(`routing.targetKind.${summary.proposedRouting.targetKind}`)}:{" "}
            <span className="font-mono">
              {summary.proposedRouting.targetKind === "agent"
                ? (summary.proposedRouting.agentLabel ??
                  summary.proposedRouting.attachmentId ??
                  "—")
                : (summary.proposedRouting.flowLabel ??
                  summary.proposedRouting.flowId ??
                  "—")}
            </span>
          </p>
          {summary.proposedRouting.staleReason ? (
            <p className="text-attention" role="status">
              {t(`routing.stale.${summary.proposedRouting.staleReason}`)}
            </p>
          ) : null}
        </div>
      ) : null}
      {executionContext &&
      (executionContext.hostDisplayName ||
        executionContext.observedTarget ||
        executionContext.observedSha ||
        executionContext.driftDetected) ? (
        <div
          className="space-y-1 text-xs text-mute"
          data-testid="task-qualification-execution-context"
        >
          {executionContext.hostDisplayName ? (
            <p>
              {t("executionHost")}: {executionContext.hostDisplayName}
            </p>
          ) : null}
          {executionContext.observedTarget || executionContext.observedSha ? (
            <p className="break-all font-mono">
              {t("observedPin")}: {executionContext.observedTarget ?? "—"} @{" "}
              {executionContext.observedSha ?? t("shaUnavailable")}
            </p>
          ) : null}
          {executionContext.driftDetected ? (
            <p className="text-attention" role="status">
              {t("driftDetected")}
            </p>
          ) : null}
        </div>
      ) : null}
      {summary.sourceFailure ? (
        <div className="space-y-2">
          <p className="text-sm">{launchT("admission.triageFailed")}</p>
          <TaskQualificationSourceFailureNotice
            failure={summary.sourceFailure}
          />
        </div>
      ) : null}
      {summary.nextActions.length ? (
        <ul className="list-disc pl-5 text-sm">
          {summary.nextActions.map((item, index) => (
            <li key={index}>{item}</li>
          ))}
        </ul>
      ) : null}
      <p className="text-xs text-mute">{t("freshnessHint")}</p>
      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      {saved ? <p role="status">{t("saved")}</p> : null}
      {canAct ? (
        <>
          <Button
            ref={viewEvidenceRef}
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void load()}
          >
            {t("viewEvidence")}
          </Button>
          {history ? (
            <>
              <ul className="space-y-3">
                {history.items.map((item) => (
                  <li
                    key={item.qualificationId}
                    className="rounded-lg border border-line p-3"
                  >
                    <p className="text-sm">
                      #{item.qualificationRevision} ·{" "}
                      {t(`decision.${item.decision}`)} ·{" "}
                      {t(`publication.${item.publicationState}`)}
                    </p>
                    <p className="break-all font-mono text-xs text-mute">
                      {item.evidenceTarget} @{" "}
                      {item.evidenceSha ?? t("shaUnavailable")}
                    </p>
                    {item.proposedRouting ? (
                      <p
                        className="text-xs text-mute"
                        data-testid="task-qualification-history-routing"
                      >
                        {t(
                          `routing.targetKind.${item.proposedRouting.targetKind}`,
                        )}
                        :{" "}
                        <span className="font-mono">
                          {item.proposedRouting.targetKind === "agent"
                            ? (item.proposedRouting.agentLabel ??
                              item.proposedRouting.attachmentId ??
                              "—")
                            : (item.proposedRouting.flowLabel ??
                              item.proposedRouting.flowId ??
                              "—")}
                        </span>
                        {item.proposedRouting.staleReason
                          ? ` · ${t(`routing.stale.${item.proposedRouting.staleReason}`)}`
                          : ""}
                      </p>
                    ) : null}
                    {item.runId ? (
                      <Link
                        className="text-xs underline"
                        href={`/runs/${item.runId}`}
                      >
                        {t("sourceRun")}
                      </Link>
                    ) : null}
                    <details>
                      <summary className="cursor-pointer text-sm">
                        {t("checksTitle")}
                      </summary>
                      <ul className="space-y-2 py-2">
                        {item.qualification.checks.map((check) => (
                          <li key={check.dimension} className="text-sm">
                            <strong>
                              {t(`dimension.${check.dimension}`)}:{" "}
                              {t(`checkState.${check.state}`)}
                            </strong>
                            <p>{check.rationale}</p>
                            {check.evidenceIds.map((id) => {
                              const ref = item.qualification.evidenceRefs.find(
                                (ref) => ref.id === id,
                              );

                              return (
                                <p
                                  key={id}
                                  className="break-all font-mono text-xs text-mute"
                                >
                                  {ref?.reference ?? id}
                                </p>
                              );
                            })}
                          </li>
                        ))}
                      </ul>
                      {item.qualification.nextActions.map((action, index) => (
                        <p key={index} className="text-sm">
                          {action}
                        </p>
                      ))}
                    </details>
                    <details>
                      <summary className="cursor-pointer text-sm">
                        {t("authoring.structuredResult")}
                      </summary>
                      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">
                        {JSON.stringify(item.qualification, null, 2)}
                      </pre>
                    </details>
                  </li>
                ))}
              </ul>
              {history.nextCursor ? (
                <Button
                  isDisabled={busy && !loadingOlder}
                  isPending={loadingOlder}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => void load(history.nextCursor!)}
                >
                  {t("older")}
                </Button>
              ) : null}
            </>
          ) : null}
          <Button
            ref={humanAssessmentRef}
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void openAssessment()}
          >
            {t("humanAssessment")}
          </Button>
          {draft ? (
            <HumanAssessmentForm
              endpoint={`${endpoint}/human-assessment`}
              initialDraft={draft}
              open={assessmentOpen}
              proposedRouting={summary.proposedRouting ?? null}
              routingStatus={summary.routingStatus ?? "none"}
              slug={slug}
              onClose={() => setAssessmentOpen(false)}
              onSaved={() => {
                setAssessmentOpen(false);
                setDraft(null);
                setSaved(true);
                router.refresh();
                void load();
              }}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}
