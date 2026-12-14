"use client";

/**
 * One inbox card for a task whose run holds several open requests. A Plan
 * review shows its sequence — answer the blocking decisions one at a time, let
 * the plan be reworked, then open it and approve — and the next decision takes
 * the answered one's place. Other requests of the run are listed in the card.
 *
 * Each request is still answered through `HitlPanel`; this card only orders
 * and frames them (`lib/inbox/hitl-task-groups.ts`).
 */

import type {
  HitlInboxEntry,
  PlanReviewSequence,
  PlanReviewStep,
} from "@/lib/inbox/hitl-task-groups";
import type { HitlItem } from "@/lib/queries/hitl";
import type { ReactElement } from "react";

import {
  ArrowTopRightOnSquareIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import {
  HitlCardHeader,
  hitlCardClassName,
} from "@/components/inbox/hitl-card";
import { HitlPanel, revealHitlResponse } from "@/components/inbox/hitl-panel";
import { buttonRecipe } from "@/components/ui/primitives";

type TaskEntry = Extract<HitlInboxEntry, { kind: "task" }>;

interface HitlTaskCardProps {
  entry: TaskEntry;
  canAct: boolean;
  canReadRepoFiles?: boolean;
  currentUserId: string;
}

const CRITICALITY_RANK: Record<NonNullable<HitlItem["criticality"]>, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

function highestCriticality(items: HitlItem[]): HitlItem["criticality"] {
  return items.reduce<HitlItem["criticality"]>(
    (highest, item) =>
      item.criticality !== null &&
      (highest === null ||
        CRITICALITY_RANK[item.criticality] > CRITICALITY_RANK[highest])
        ? item.criticality
        : highest,
    null,
  );
}

/** The run page's pending card, where the Plan-review panel and Approve live. */
export function planReviewHref(runId: string): string {
  return `/runs/${runId}#pending-input`;
}

export function HitlTaskCard({
  entry,
  canAct,
  canReadRepoFiles = false,
  currentUserId,
}: HitlTaskCardProps): ReactElement {
  const criticality = highestCriticality(entry.items);

  return (
    <article
      className={hitlCardClassName(criticality)}
      data-criticality={criticality ?? "none"}
      data-run-id={entry.runId}
      data-testid="hitl-task-card"
    >
      {entry.planReview ? (
        <PlanReviewTask
          canAct={canAct}
          canReadRepoFiles={canReadRepoFiles}
          criticality={criticality}
          currentUserId={currentUserId}
          entry={entry}
          sequence={entry.planReview}
        />
      ) : (
        <TaskRequests
          canAct={canAct}
          canReadRepoFiles={canReadRepoFiles}
          criticality={criticality}
          currentUserId={currentUserId}
          entry={entry}
        />
      )}
    </article>
  );
}

interface TaskBodyProps {
  entry: TaskEntry;
  canAct: boolean;
  canReadRepoFiles: boolean;
  criticality: HitlItem["criticality"];
  currentUserId: string;
}

function PlanReviewTask({
  entry,
  sequence,
  canAct,
  canReadRepoFiles,
  criticality,
  currentUserId,
}: TaskBodyProps & { sequence: PlanReviewSequence }): ReactElement {
  const t = useTranslations("inbox.taskCard");
  const [expanded, setExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const current = sequence.step === "decisions" ? sequence.decisions[0] : null;
  const currentId = current?.hitlRequestId ?? null;
  const shownId = useRef(currentId);

  // An answer refreshes the inbox and the next decision takes its place; keep
  // the reader on it instead of dropping focus with the answered panel.
  useEffect(() => {
    if (shownId.current === currentId) return;
    shownId.current = currentId;
    if (!expanded || currentId === null) return;
    revealHitlResponse(
      bodyRef.current?.querySelector<HTMLElement>(
        '[data-testid="hitl-panel-response"]',
      ) ?? null,
    );
  }, [currentId, expanded]);

  const summary =
    sequence.step === "decisions"
      ? t("summary.decisions", {
          left: sequence.decisions.length,
          total: sequence.decisionCount,
        })
      : t("summary.approve");

  return (
    <>
      <HitlCardHeader
        criticality={criticality}
        detail={summary}
        item={current ?? sequence.parent ?? entry.items[0]}
        toggle={
          current
            ? { expanded, onToggle: () => setExpanded((open) => !open) }
            : undefined
        }
      />
      <PlanReviewSteps sequence={sequence} />
      <div ref={bodyRef}>
        {current ? (
          <>
            <p
              className="px-4 pt-3 font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-amber"
              data-testid="plan-review-decision-position"
            >
              {t("decisionPosition", {
                n: sequence.answeredCount + 1,
                m: sequence.decisionCount,
              })}
            </p>
            <HitlPanel
              key={current.hitlRequestId}
              canAct={canAct}
              canReadRepoFiles={canReadRepoFiles}
              currentUserId={currentUserId}
              expanded={expanded}
              item={current}
              onRequestExpand={() => setExpanded(true)}
            />
          </>
        ) : (
          <div className="flex flex-wrap items-center gap-2 px-4 pb-3.5 pt-3">
            <a
              className={buttonRecipe({ variant: "primary", size: "sm" })}
              data-testid="plan-review-open-plan"
              href={planReviewHref(entry.runId)}
            >
              {t("openPlan")}
              <ArrowTopRightOnSquareIcon
                aria-hidden="true"
                className="h-3.5 w-3.5"
              />
            </a>
          </div>
        )}
      </div>
    </>
  );
}

const STEPS: readonly PlanReviewStep[] = ["decisions", "rework", "approve"];

function PlanReviewSteps({
  sequence,
}: {
  sequence: PlanReviewSequence;
}): ReactElement {
  const t = useTranslations("inbox.taskCard");
  const currentIndex = STEPS.indexOf(sequence.step);
  const detail = (step: PlanReviewStep, state: StepState): string => {
    if (step === "decisions") {
      return sequence.decisionCount === 0
        ? t("steps.decisions.none")
        : t("steps.decisions.progress", {
            answered: sequence.answeredCount,
            total: sequence.decisionCount,
          });
    }
    if (step === "rework" && state === "done") {
      return sequence.reworked
        ? t("steps.rework.done")
        : t("steps.rework.skipped");
    }

    return t(`steps.${step}.${state}`);
  };

  return (
    <ol
      aria-label={t("stepsLabel")}
      className="mx-4 mt-3 grid gap-1.5 rounded-[10px] border border-line bg-ivory px-3 py-2.5"
      data-testid="plan-review-steps"
    >
      {STEPS.map((step, index) => {
        const state: StepState =
          index < currentIndex
            ? "done"
            : index === currentIndex
              ? "current"
              : "upcoming";

        return (
          <li
            key={step}
            aria-current={state === "current" ? "step" : undefined}
            className="flex items-start gap-2.5 text-[12.5px] leading-[1.45]"
            data-state={state}
            data-testid={`plan-review-step-${step}`}
          >
            <span
              aria-hidden="true"
              className={clsx(
                "mt-px inline-flex h-[18px] w-[18px] flex-none items-center justify-center rounded-full font-mono text-[10px] font-bold",
                state === "done" && "bg-good-soft text-good",
                state === "current" && "bg-amber text-on-amber",
                state === "upcoming" && "border border-line text-mute",
              )}
            >
              {state === "done" ? <CheckIcon className="h-3 w-3" /> : index + 1}
            </span>
            <span className="min-w-0">
              <span
                className={clsx(
                  "font-semibold",
                  state === "upcoming" ? "text-mute" : "text-ink",
                )}
              >
                {t(`steps.${step}.title`)}
              </span>
              <span className="text-mute"> · {detail(step, state)}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

type StepState = "done" | "current" | "upcoming";

function TaskRequests({
  entry,
  canAct,
  canReadRepoFiles,
  criticality,
  currentUserId,
}: TaskBodyProps): ReactElement {
  const t = useTranslations("inbox.taskCard");

  return (
    <>
      <HitlCardHeader
        criticality={criticality}
        detail={t("requestCount", { count: entry.items.length })}
        item={entry.items[0]}
      />
      <ol className="mt-2.5" data-testid="hitl-task-requests">
        {entry.items.map((item, index) => (
          <TaskRequest
            key={item.hitlRequestId}
            canAct={canAct}
            canReadRepoFiles={canReadRepoFiles}
            currentUserId={currentUserId}
            item={item}
            position={t("requestPosition", {
              n: index + 1,
              m: entry.items.length,
            })}
          />
        ))}
      </ol>
    </>
  );
}

function TaskRequest({
  item,
  position,
  canAct,
  canReadRepoFiles,
  currentUserId,
}: {
  item: HitlItem;
  position: string;
  canAct: boolean;
  canReadRepoFiles: boolean;
  currentUserId: string;
}): ReactElement {
  const [expanded, setExpanded] = useState(false);

  return (
    <li className="border-t border-line" data-kind={item.kind}>
      <button
        aria-expanded={expanded}
        className="flex w-full items-start gap-2.5 px-4 pt-2.5 text-left"
        type="button"
        onClick={() => setExpanded((open) => !open)}
      >
        <span className="mt-px flex-none font-mono text-[10.5px] font-semibold text-mute">
          {position}
        </span>
        <span className="min-w-0 flex-1 text-[13px] leading-[1.45] text-ink-2">
          {item.prompt}
        </span>
        <span className="flex-none pt-0.5 text-mute">
          {expanded ? (
            <ChevronUpIcon aria-hidden="true" className="h-4 w-4" />
          ) : (
            <ChevronDownIcon aria-hidden="true" className="h-4 w-4" />
          )}
        </span>
      </button>
      <HitlPanel
        canAct={canAct}
        canReadRepoFiles={canReadRepoFiles}
        currentUserId={currentUserId}
        expanded={expanded}
        item={item}
        onRequestExpand={() => setExpanded(true)}
      />
    </li>
  );
}
