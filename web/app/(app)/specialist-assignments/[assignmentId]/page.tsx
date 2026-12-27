import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getFormatter, getTranslations } from "next-intl/server";

import { MessageImageAttachments } from "@/components/attachments/message-image-attachments";
import { RunIsolationInspector } from "@/components/runs/run-isolation-inspector";
import { buildRunIsolationInspectorLabels } from "@/components/runs/run-isolation-labels";
import { RunRecoverActions } from "@/components/runs/run-recover-actions";
import { WorkspaceIntegrityNotice } from "@/components/runs/workspace-integrity-notice";
import { AssignmentAcceptanceForm } from "@/components/specialist-assignments/assignment-acceptance-form";
import { AssignmentDelivery } from "@/components/specialist-assignments/assignment-delivery";
import {
  AssignmentExecutionSummaryCard,
  resolveAssignmentExecutionSummary,
} from "@/components/specialist-assignments/assignment-execution-summary";
import { AssignmentKnowledge } from "@/components/specialist-assignments/assignment-knowledge";
import { AssignmentLifecycle } from "@/components/specialist-assignments/assignment-lifecycle";
import { AssignmentLiveRefresh } from "@/components/specialist-assignments/assignment-live-refresh";
import { AssignmentStatusPill } from "@/components/specialist-assignments/assignment-status-pill";
import { AssignmentStreamProvider } from "@/components/specialist-assignments/assignment-stream-provider";
import { AssignmentWork } from "@/components/specialist-assignments/assignment-work";
import { StandOperationControls } from "@/components/specialist-assignments/operation-controls";
import { PageHeader } from "@/components/ui/page-header";
import { hasActiveGlobalRole, requireActiveSession } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { isMaisterError } from "@/lib/errors";
import { awaitsIsolationRetirement } from "@/lib/execution-isolation/run-projection-contract";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import { loadSpecialistAssignmentDetailView } from "@/lib/specialist-assignments/detail-page-view";

const receiptTime = { dateStyle: "medium", timeStyle: "short" } as const;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("specialistAssignments");

  return { title: t("title") };
}

export default async function SpecialistAssignmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ assignmentId: string }>;
  searchParams: Promise<{ workCursor?: string | string[] }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const { assignmentId } = await params;
  const workCursor = parseBrowserPageCursor((await searchParams).workCursor);
  const t = await getTranslations("specialistAssignments");
  const tRun = await getTranslations("run");
  const isolationLabels = buildRunIsolationInspectorLabels(tRun);
  const tOperational = await getTranslations("operationalAgents");
  const format = await getFormatter();

  let detailView: Awaited<
    ReturnType<typeof loadSpecialistAssignmentDetailView>
  >;

  try {
    detailView = await loadSpecialistAssignmentDetailView(
      user.id,
      assignmentId,
      workCursor,
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      ["UNAUTHORIZED", "PRECONDITION"].includes(error.code)
    ) {
      notFound();
    }
    throw error;
  }

  const {
    assignment,
    recovery,
    coordinatorRecovery,
    context,
    input,
    inputAttachments,
    runs,
    runIsolationById,
    stand,
    review,
    live,
    canChange,
    admission,
    operations,
    incidents,
    work,
    canDecide,
    delivery,
    canReplay,
    actorNames,
    successorChoices,
    executionSummaryRaw,
  } = detailView;
  const executionSummary = resolveAssignmentExecutionSummary(
    executionSummaryRaw,
    (key) => tOperational(key),
  );
  const authority = input.snapshot.authoritySnapshot;
  const inputText = input.snapshot.objectiveInput.input.trim();
  const actorLabel = (actor: { kind: string; id: string | null }) =>
    (actor.id && actorNames[actor.id]) ??
    actor.id ??
    t(`actorKind.${actor.kind}`);

  const primaryLiveRun = live
    ? runs.find((run) => isLiveRunStatus(run.status))
    : null;
  const retirementRunIds = runs.flatMap(({ id }) => {
    const isolation = runIsolationById[id];

    return isolation && awaitsIsolationRetirement(isolation.projection)
      ? [id]
      : [];
  });
  const content = (
    <section className="mx-auto flex w-full max-w-5xl flex-col gap-5">
      <PageHeader
        actions={
          <>
            <AssignmentStatusPill
              label={t(`status.${assignment.status}`)}
              status={assignment.status}
            />
            <AssignmentLiveRefresh
              assignmentId={assignment.id}
              revision={assignment.revision}
              runId={primaryLiveRun?.id ?? null}
            />
          </>
        }
        eyebrow={
          <Link
            className="underline-offset-2 hover:underline"
            href="/specialist-assignments"
          >
            {t("title")}
          </Link>
        }
        size="compact"
        subtitle={assignment.expectedOutcome}
        title={assignment.objective}
      />
      <dl className="grid gap-4 rounded-xl border border-line bg-paper p-5 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-mute">{t("specialist")}</dt>
          <dd>{input.snapshot.standingDefinition.definition.name}</dd>
        </div>
        <div>
          <dt className="text-mute">{t("owner")}</dt>
          <dd>
            {t(assignment.owner.kind === "company" ? "company" : "project")}
          </dd>
        </div>
        <div>
          <dt className="text-mute">{t("revision")}</dt>
          <dd>{assignment.revision}</dd>
        </div>
        <div>
          <dt className="text-mute">{t("inputRevision")}</dt>
          <dd>{assignment.inputRevision}</dd>
        </div>
        <div>
          <dt className="text-mute">{t("contextRevision")}</dt>
          <dd>{assignment.contextRevision}</dd>
        </div>
        <div>
          <dt className="text-mute">{t("assignmentId")}</dt>
          <dd className="break-all">{assignment.id}</dd>
        </div>
      </dl>
      {inputText.length > 0 || inputAttachments.length > 0 ? (
        <section
          className="rounded-xl border border-line bg-paper p-5 text-sm"
          data-testid="specialist-assignment-input-section"
        >
          <h2 className="m-0 text-sm font-semibold">{t("input")}</h2>
          {inputText.length > 0 ? (
            <p className="mt-2 whitespace-pre-wrap break-words text-ink">
              {inputText}
            </p>
          ) : null}
          {inputAttachments.length > 0 ? (
            <MessageImageAttachments
              attachments={inputAttachments}
              className="mt-3"
            />
          ) : null}
        </section>
      ) : null}
      {admission?.carrier ? (
        <Link className="text-sm underline" href={admission.carrier.taskHref}>
          {t("carrierTask")} {admission.carrier.taskNumber}
        </Link>
      ) : null}
      <details className="rounded-xl border border-line bg-paper p-5 text-sm">
        <summary className="cursor-pointer font-semibold">
          {t("configuration")}
        </summary>
        <dl className="mt-3 space-y-2 break-all">
          <div>
            <dt className="text-mute">{t("packageRevision")}</dt>
            <dd>{input.snapshot.standingDefinition.packageRevision}</dd>
          </div>
          <div>
            <dt className="text-mute">{t("definitionDigest")}</dt>
            <dd>{input.snapshot.standingDefinition.definitionSha256}</dd>
          </div>
          <div>
            <dt className="text-mute">{t("observedAt")}</dt>
            <dd>
              {format.dateTime(
                new Date(input.snapshot.authoritySnapshot.capturedAt),
                { dateStyle: "medium", timeStyle: "short" },
              )}
            </dd>
          </div>
        </dl>
        <h3 className="mt-4 text-sm font-semibold">{t("authority")}</h3>
        <dl className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="text-mute">{t("authorityActor")}</dt>
            <dd>{actorLabel(authority.actor)}</dd>
          </div>
          <div>
            <dt className="text-mute">{t("executionPreset")}</dt>
            <dd>{t(`preset.${authority.executionPolicy.preset}`)}</dd>
          </div>
        </dl>
        <ul className="mt-2 flex flex-wrap gap-2 text-xs">
          {authority.witnesses.map((witness, index) => (
            <li
              key={`${witness.kind}:${index}`}
              className="rounded-full border border-line px-2 py-0.5"
            >
              {witness.kind === "company_grant"
                ? witness.action
                : witness.kind === "project_membership"
                  ? `${t("witness.project_membership")} · ${witness.role}`
                  : t("witness.project_administrator")}
            </li>
          ))}
        </ul>
      </details>
      {assignment.status === "waiting_input" ? (
        <p className="rounded-xl border border-line bg-paper p-4 text-sm">
          {t("pendingInput")}{" "}
          <Link className="underline" href="/inbox">
            {t("openInbox")}
          </Link>
        </p>
      ) : null}
      {assignment.blockers.length ? (
        <div className="rounded-xl border border-line bg-paper p-5">
          <h2 className="font-semibold">{t("blockers")}</h2>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">
            {assignment.blockers.map((blocker) => (
              <li key={blocker}>{blocker}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {context.entries.length ? (
        <div className="rounded-xl border border-line bg-paper p-5">
          <h2 className="font-semibold">{t("workingContext")}</h2>
          <ul className="mt-3 divide-y divide-line">
            {context.entries.map(({ entry, actor, introducedRevision }) => (
              <li key={entry.id} className="space-y-1 py-3 text-sm">
                <p>{entry.text}</p>
                <p className="text-xs text-mute">
                  {t(`entry.${entry.kind}`)} · {actorLabel(actor)} ·{" "}
                  {t("revision")} {introducedRevision}
                </p>
                {entry.kind === "accepted" ? (
                  <Link
                    className="underline"
                    href={`/knowledge/results/${entry.acceptedWork.childRunId}/${entry.acceptedWork.resultRevision}`}
                  >
                    {t("acceptedFindings")}
                  </Link>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {incidents.length ? (
        <section className="space-y-3 rounded-xl border border-line bg-paper p-5">
          <h2 className="font-semibold">{t("incidents")}</h2>
          <ul className="space-y-3 text-sm">
            {incidents.map((incident) => (
              <li key={incident.id} id={`stand-incident-${incident.id}`}>
                <p>
                  {t(`incidentReason.${incident.reason}`)} ·{" "}
                  {t(`incidentState.${incident.state}`)}
                </p>
                <p className="text-mute">
                  {t("incidentOccurrences", {
                    count: incident.occurrenceCount,
                  })}{" "}
                  ·{" "}
                  {format.dateTime(new Date(incident.lastAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </p>
                {incident.state === "open" ? (
                  <p>{t("incidentRecovery")}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {operations.some(Boolean) ? (
        <div className="space-y-3">
          <h2 className="font-semibold">{t("operations")}</h2>
          {operations
            .flatMap((view) => (view ? [view] : []))
            .map(({ operation, action, approvedAt, effect, verification }) => (
              <article
                key={operation.id}
                className="rounded-xl border border-line bg-paper p-5"
              >
                <h3 className="font-medium">{operation.componentId}</h3>
                <p className="break-all text-xs text-mute">{operation.id}</p>
                <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-3">
                  <div>
                    <dt className="text-mute">{t("effect")}</dt>
                    <dd>{t(`effectState.${operation.effectState}`)}</dd>
                  </div>
                  <div>
                    <dt className="text-mute">{t("verification")}</dt>
                    <dd>{t(`health.${operation.verificationState}`)}</dd>
                  </div>
                  <div>
                    <dt className="text-mute">{t("disposition")}</dt>
                    <dd>{t(`dispositionState.${operation.disposition}`)}</dd>
                  </div>
                </dl>
                {approvedAt ? (
                  <p className="mt-3 text-sm">
                    {t("approvalRecorded")} ·{" "}
                    {format.dateTime(approvedAt, receiptTime)}
                  </p>
                ) : null}
                {effect.length ? (
                  <details className="mt-3 text-sm">
                    <summary className="cursor-pointer">
                      {t("receipts")} ({effect.length})
                    </summary>
                    <ul className="mt-2 space-y-2">
                      {effect.map(({ id, capturedAt, receipt }) => (
                        <li key={id} className="break-all">
                          <p>
                            {t(`effectState.${receipt.effectState}`)} ·{" "}
                            {format.dateTime(capturedAt, receiptTime)}
                          </p>
                          <p className="text-xs text-mute">{id}</p>
                          {receipt.beforeInvocation ? (
                            <p className="text-xs">
                              {t("beforeInvocation")} {receipt.beforeInvocation}
                            </p>
                          ) : null}
                          {receipt.afterInvocation ? (
                            <p className="text-xs">
                              {t("afterInvocation")} {receipt.afterInvocation}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
                {verification.length ? (
                  <details className="mt-3 text-sm">
                    <summary className="cursor-pointer">
                      {t("verificationReceipts")} ({verification.length})
                    </summary>
                    <ul className="mt-2 space-y-2">
                      {verification.map(
                        ({ id, observedAt, state, effectReceiptId }) => (
                          <li key={id} className="break-all">
                            <p>
                              {t(`health.${state}`)} ·{" "}
                              {format.dateTime(observedAt, receiptTime)}
                            </p>
                            <p className="text-xs text-mute">{id}</p>
                            <p className="text-xs">
                              {t("effect")} {effectReceiptId}
                            </p>
                          </li>
                        ),
                      )}
                    </ul>
                  </details>
                ) : null}
                <StandOperationControls
                  canRecover={stand.canRecover}
                  canRestart={stand.canRestart}
                  canVerify={stand.verifiableOperationIds.includes(
                    operation.id,
                  )}
                  needsApproval={action === "restart" && !approvedAt}
                  operation={operation}
                  successorChoices={successorChoices[operation.id] ?? []}
                />
              </article>
            ))}
        </div>
      ) : null}
      <AssignmentWork
        assignmentId={assignment.id}
        canDecide={canDecide}
        items={work?.items ?? null}
        nextCursor={work?.nextCursor ?? null}
        paged={workCursor.present}
      />
      {delivery ? (
        <AssignmentDelivery
          assignmentId={assignment.id}
          canReplay={canReplay}
          delivery={delivery}
        />
      ) : null}
      {!assignment.cancellationPending &&
      review &&
      runs.some(({ id }) => id === review.result.runId) ? (
        <AssignmentAcceptanceForm assignmentId={assignmentId} review={review} />
      ) : null}
      {assignment.status === "completed" && assignment.acceptedResult ? (
        <AssignmentKnowledge assignmentId={assignment.id} />
      ) : null}
      {coordinatorRecovery && !assignment.cancellationPending ? (
        <RunRecoverActions
          canRecover
          canDiscard={false}
          runId={coordinatorRecovery}
        />
      ) : null}
      {assignment.cancellationPending ? (
        <p
          className="rounded-xl border border-line bg-paper p-5 text-sm"
          role="status"
        >
          {t("cancelPending")}
        </p>
      ) : null}
      {recovery ? (
        <p className="rounded-xl border border-line bg-paper p-5 text-sm">
          {t("terminalRecovery")}
        </p>
      ) : null}
      <AssignmentExecutionSummaryCard
        labels={{
          executionHost: t("executionHost"),
          workspaceProfile: t("workspaceProfile"),
          companyGrantStatus: t("companyGrantStatus"),
          placementRefusal: t("placementRefusal"),
          companyGrantStateLabel: (status) => t(`companyGrantState.${status}`),
        }}
        summary={executionSummary}
      />
      {canChange && !assignment.cancellationPending ? (
        <AssignmentLifecycle
          assignmentId={assignmentId}
          live={live}
          revision={assignment.revision}
        />
      ) : null}
      {runs.length ? (
        <div className="rounded-xl border border-line bg-paper p-5">
          <h2 className="font-semibold">{t("runs")}</h2>
          <ul className="mt-2 divide-y divide-line text-sm">
            {runs.map((run) => {
              const isolation = runIsolationById[run.id];
              const runLabel = `${t(`runKind.${run.runKind === "agent" ? "agent" : "flow"}`)} · ${
                run.launchedAt
                  ? format.dateTime(run.launchedAt, receiptTime)
                  : t("runLaunchTimeUnavailable")
              }`;

              return (
                <li
                  key={run.id}
                  className="flex flex-wrap items-baseline justify-between gap-2 py-2"
                >
                  {run.projectId !== null ? (
                    <Link
                      className="underline"
                      href={`/runs/${encodeURIComponent(run.id)}`}
                    >
                      {runLabel}
                    </Link>
                  ) : (
                    <span className="font-medium text-ink">{runLabel}</span>
                  )}
                  <span className="text-mute">{run.status}</span>
                  {run.companyFlowIntegrityLimits?.map((limit) => (
                    <div key={limit.stage} className="basis-full">
                      <WorkspaceIntegrityNotice
                        isGlobalAdmin={hasActiveGlobalRole(user, "admin")}
                        limit={limit}
                        runId={run.id}
                      />
                    </div>
                  ))}
                  {isolation &&
                  (isolation.projection.slots.length ||
                    primaryLiveRun?.id === run.id) ? (
                    <div className="basis-full pt-2">
                      <RunIsolationInspector
                        canRetryVerification={isolation.canRetryVerification}
                        initial={isolation.projection}
                        labels={isolationLabels}
                        runId={run.id}
                      />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );

  return (
    <AssignmentStreamProvider
      assignmentId={assignment.id}
      liveRunId={primaryLiveRun?.id ?? null}
      retirementRunIds={retirementRunIds}
    >
      {content}
    </AssignmentStreamProvider>
  );
}
