import type { ReactElement } from "react";
import type {
  TaskLatestAgentReport,
  TaskRunRow,
} from "@/lib/queries/task-detail";

import Link from "next/link";
import { CheckCircleIcon, DocumentTextIcon } from "@heroicons/react/24/outline";

import { TaskCompleteAction } from "@/components/social/task-complete-action";
import {
  TaskReturnAction,
  type TaskReturnActionLabels,
} from "@/components/tasks/task-return-action";
import { TaskRunArtifactView as ArtifactView } from "@/components/tasks/task-run-artifact";

export type TaskResultCardLabels = {
  title: string;
  resolvingRun: string;
  resolvingUnknown: string;
  openChanges: string;
  openRun: string;
  reportTitle: string;
  reportAcceptedBadge: string;
  reportPendingAcceptance: string;
  reportEvidenceRestricted: string;
  reportOutcomeIncomplete: string;
  reportRevision: string;
  evidenceArtifactsLabel?: string;
  verificationChecksLabel?: string;
  verificationSources: Record<"observed" | "reported", string>;
  acceptResult: string;
  acceptingResult: string;
  acceptFailed: string;
};

// D10 / P-1 & ADR-255 (P7/DAD-10): a Done task leads with its result — code
// delivery shows Git/PR artifact + diff link, while a non-code report shows the
// retained report summary/revision (readable even after workspace cleanup).
export function TaskResultCard({
  resolvingRun,
  retainedReport,
  canAct,
  returnActionLabels,
  labels,
  artifactLabels,
}: {
  resolvingRun: TaskRunRow | null;
  retainedReport?: TaskLatestAgentReport | null;
  canAct?: boolean;
  returnActionLabels?: TaskReturnActionLabels;
  labels: TaskResultCardLabels;
  artifactLabels: Parameters<typeof ArtifactView>[0]["labels"];
}): ReactElement {
  const isNonCode =
    retainedReport !== null &&
    retainedReport !== undefined &&
    retainedReport.obligation === "non_code_report" &&
    (!resolvingRun || retainedReport.runId === resolvingRun.id);
  const canReturn =
    Boolean(canAct) &&
    Boolean(returnActionLabels) &&
    resolvingRun?.runKind === "agent" &&
    resolvingRun.executionRole === "primary";

  return (
    <section
      className="flex flex-col gap-2 rounded-lg border border-good bg-good-soft p-3"
      data-testid="task-result-card"
      id="task-result"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 inline-flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-[0.08em] text-good">
          <CheckCircleIcon aria-hidden="true" className="h-4 w-4" />
          {isNonCode ? labels.reportTitle : labels.title}
        </h2>
        {isNonCode ? (
          <span className="rounded border border-good/40 bg-paper px-1.5 py-0.5 font-mono text-[10px] font-semibold text-good">
            {labels.reportAcceptedBadge} · {labels.reportRevision}{" "}
            {retainedReport.revision}
          </span>
        ) : null}
      </div>
      {resolvingRun ? (
        <div className="flex flex-wrap items-center gap-3 text-[12px]">
          <span className="text-mute">{labels.resolvingRun}</span>
          <Link
            className="font-mono font-semibold text-amber hover:underline"
            href={`/runs/${resolvingRun.id}`}
          >
            {resolvingRun.id.slice(0, 8)}
          </Link>
          {isNonCode ? (
            <Link
              className="font-mono text-[11px] font-semibold text-amber hover:underline"
              href={`/runs/${resolvingRun.id}`}
            >
              {labels.openRun}
            </Link>
          ) : (
            <>
              <ArtifactView
                artifact={resolvingRun.delivery.artifact}
                labels={artifactLabels}
              />
              <Link
                className="font-mono text-[11px] font-semibold text-amber hover:underline"
                href={`/runs/${resolvingRun.id}?tab=changes`}
              >
                {labels.openChanges}
              </Link>
            </>
          )}
        </div>
      ) : (
        <p className="m-0 text-[12px] text-mute">{labels.resolvingUnknown}</p>
      )}
      {isNonCode ? (
        retainedReport.evidenceAuthorized ? (
          <div
            className="flex flex-col gap-1 rounded border border-good/30 bg-paper p-2.5 text-[12.5px] text-ink"
            data-testid="task-retained-report-body"
          >
            <p className="m-0 font-medium">{retainedReport.summary}</p>
            {retainedReport.workSummary ? (
              <p className="m-0 text-[12px] text-ink-2">
                {retainedReport.workSummary}
              </p>
            ) : null}
          </div>
        ) : (
          <p className="m-0 text-[12px] text-mute">
            {labels.reportEvidenceRestricted}
          </p>
        )
      ) : null}
      {canReturn && resolvingRun && returnActionLabels ? (
        <div className="pt-1">
          <TaskReturnAction
            labels={returnActionLabels}
            runId={resolvingRun.id}
          />
        </div>
      ) : null}
    </section>
  );
}

/**
 * ADR-255 (P7/DAD-10): contextual retained non-code report review panel shown
 * while a non-code report task awaits explicit session-authenticated human
 * acceptance. Readable even when no workspace exists or after cleanup.
 */
export function TaskNonCodeReportReviewCard({
  slug,
  taskNumber,
  expectedRevision,
  canAct,
  report,
  returnActionLabels,
  labels,
}: {
  slug: string;
  taskNumber: number;
  expectedRevision: number;
  canAct: boolean;
  report: TaskLatestAgentReport;
  returnActionLabels?: TaskReturnActionLabels;
  labels: TaskResultCardLabels;
}): ReactElement {
  return (
    <section
      className="flex flex-col gap-2.5 rounded-lg border border-amber-line bg-amber-soft/40 p-3"
      data-testid="task-non-code-report-card"
      id="task-non-code-report"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 inline-flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-[0.08em] text-amber">
          <DocumentTextIcon aria-hidden="true" className="h-4 w-4" />
          {labels.reportTitle}
        </h2>
        <span className="font-mono text-[10.5px] text-mute">
          {labels.reportRevision} {report.revision}
        </span>
      </div>
      {report.evidenceAuthorized ? (
        <div
          className="flex flex-col gap-1 rounded border border-line-soft bg-paper p-2.5 text-[12.5px] text-ink"
          data-testid="task-retained-report-body"
        >
          <p className="m-0 font-medium">{report.summary}</p>
          {report.workSummary ? (
            <p className="m-0 text-[12px] text-ink-2">{report.workSummary}</p>
          ) : null}
          {report.limitations.length > 0 ? (
            <ul className="m-0 list-disc pl-4 text-[11.5px] text-mute">
              {report.limitations.map((item, idx) => (
                <li key={idx}>{item}</li>
              ))}
            </ul>
          ) : null}
          {report.boundArtifactIds && report.boundArtifactIds.length > 0 ? (
            <div
              className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-mute"
              data-testid="task-retained-report-artifacts"
            >
              <span className="font-semibold text-ink-2">
                {labels.evidenceArtifactsLabel ?? "Bound artifacts"}:
              </span>
              {report.boundArtifactIds.map((artifactId) => (
                <code
                  key={artifactId}
                  className="rounded border border-line-soft bg-ivory px-1.5 py-0.5 font-mono text-[10px] text-ink"
                >
                  {artifactId}
                </code>
              ))}
            </div>
          ) : null}
          {report.verificationChecks && report.verificationChecks.length > 0 ? (
            <div
              className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11px] text-mute"
              data-testid="task-retained-report-checks"
            >
              <span className="font-semibold text-ink-2">
                {labels.verificationChecksLabel ?? "Verification checks"}:
              </span>
              {report.verificationChecks.map((check, idx) => (
                <span
                  key={`${check.name}-${idx}`}
                  className="rounded border border-line-soft bg-ivory px-1.5 py-0.5 font-mono text-[10px] text-ink"
                >
                  {labels.verificationSources[check.source]} · {check.name} ·{" "}
                  {check.status}
                </span>
              ))}
            </div>
          ) : null}
        </div>
      ) : (
        <p className="m-0 text-[12px] text-mute">
          {labels.reportEvidenceRestricted}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3 text-[12px]">
          <Link
            className="font-mono text-[11px] font-semibold text-amber hover:underline"
            href={`/runs/${report.runId}`}
          >
            {labels.openRun}
          </Link>
          {!report.canAcceptNonCode ? (
            <span className="text-[11.5px] text-mute">
              {report.evidenceAuthorized
                ? labels.reportOutcomeIncomplete
                : labels.reportPendingAcceptance}
            </span>
          ) : null}
        </div>
        {canAct && report.canAcceptNonCode ? (
          <TaskCompleteAction
            expectedRevision={expectedRevision}
            labels={{
              complete: labels.acceptResult,
              completing: labels.acceptingResult,
              error: labels.acceptFailed,
            }}
            nonCodeAcceptance={{
              runId: report.runId,
              targetRevision: report.targetRevision,
              resultRevision: report.revision,
              resultSha256: report.resultSha256,
              ...(report.artifactVersion
                ? { artifactVersion: report.artifactVersion }
                : {}),
            }}
            slug={slug}
            taskNumber={taskNumber}
          />
        ) : null}
      </div>
      {canAct && returnActionLabels ? (
        <div className="pt-1">
          <TaskReturnAction labels={returnActionLabels} runId={report.runId} />
        </div>
      ) : null}
    </section>
  );
}
