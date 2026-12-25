import type { ReactElement } from "react";
import type { loadTaskDetailPageData } from "@/lib/queries/task-detail-page";

import Link from "next/link";

import { TaskQualificationControl } from "@/components/agents/task-qualification-control";
import { TaskLaunchHoldControl } from "@/components/board/task-launch-hold-control";
import { isManualTriageHold } from "@/lib/tasks/manual-launch-hold";

type LoadedTaskPageData = NonNullable<
  Awaited<ReturnType<typeof loadTaskDetailPageData>>
>;

const SECONDARY_LINK_CLASS =
  "inline-flex h-8 items-center rounded-md border border-line bg-paper px-3 font-mono text-[11px] font-semibold text-ink-2 hover:border-amber hover:text-amber";

export function TaskQualificationSection({
  slug,
  task,
  canAct,
  qualification,
  qualificationExecutionContext,
  qualificationSummaryTitle,
  initiatives,
  reviewed,
  productLabels,
}: {
  slug: string;
  task: LoadedTaskPageData["detail"]["task"];
  canAct: boolean;
  qualification: LoadedTaskPageData["qualification"];
  qualificationExecutionContext: LoadedTaskPageData["qualificationExecutionContext"];
  qualificationSummaryTitle: string;
  initiatives: LoadedTaskPageData["initiatives"];
  reviewed: LoadedTaskPageData["reviewed"];
  productLabels: {
    taskMaterial: string;
    materialUnavailable: string;
    openDiscussion: string;
    discussionSelection: (count: number) => string;
  };
}): ReactElement {
  const qualificationSettled =
    qualification?.decision === "ready" &&
    qualification.freshness === "current" &&
    !qualification.blockedReason;

  return (
    <>
      {isManualTriageHold(task) ? (
        <TaskLaunchHoldControl
          canAct={canAct}
          origin={
            task.triageFlagOrigin === "explicit" ||
            task.triageFlagOrigin === "dispatch_failure"
              ? task.triageFlagOrigin
              : "unknown"
          }
          revision={task.revision}
          taskId={task.id}
        />
      ) : null}
      {qualification ? (
        <details
          className="rounded-lg border border-line-soft bg-paper p-3"
          data-testid="task-qualification-section"
          id={qualification.backlogAdmission ? undefined : "task-qualification"}
          open={
            !qualificationSettled &&
            qualification.backlogAdmission !== "admitted"
          }
        >
          <summary className="cursor-pointer text-[12px] font-semibold uppercase tracking-[0.08em] text-mute">
            {qualificationSummaryTitle}
          </summary>
          <div className="mt-2">
            <TaskQualificationControl
              canAct={canAct}
              executionContext={qualificationExecutionContext}
              slug={slug}
              summary={qualification}
              taskId={task.id}
            />
          </div>
        </details>
      ) : null}
      {initiatives.length ? (
        <ul className="flex flex-wrap gap-2">
          {initiatives.map((initiative) => (
            <li key={initiative.initiativeId}>
              <Link
                className={SECONDARY_LINK_CLASS}
                href={`/product/spaces/${initiative.spaceId}/initiatives/${initiative.initiativeId}`}
              >
                I-{initiative.keySeq} · {initiative.title}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
      {reviewed.length ? (
        <section
          aria-label={productLabels.taskMaterial}
          className="grid gap-2 rounded-lg border border-line bg-paper p-3"
        >
          <h2 className="text-sm font-semibold">
            {productLabels.taskMaterial}
          </h2>
          <ul className="grid gap-2 text-sm">
            {reviewed.map((item) => (
              <li key={item.id}>
                {item.state === "unavailable" ? (
                  <p className="text-mute">
                    {productLabels.materialUnavailable}
                  </p>
                ) : (
                  <>
                    <Link
                      className="text-amber hover:underline"
                      href={item.href}
                      prefetch={false}
                    >
                      {item.kind === "artifact"
                        ? `${item.revisionTitle} · v${item.revisionNumber}`
                        : productLabels.openDiscussion}
                    </Link>
                    {item.discussion?.length ? (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-xs text-mute">
                          {productLabels.discussionSelection(
                            item.discussion.length,
                          )}
                        </summary>
                        {item.discussion.map((message) => (
                          <p
                            key={message.id}
                            className="mt-2 whitespace-pre-wrap break-words text-xs"
                          >
                            {message.content}
                          </p>
                        ))}
                      </details>
                    ) : null}
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
