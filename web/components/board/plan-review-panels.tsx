"use client";

import type { ReactElement } from "react";
import type {
  PlanReviewAssumptionView,
  PlanReviewDecisionView,
  PlanReviewParentView,
} from "@/lib/flows/plan-review-view";
import type { ArtifactPreview } from "@/lib/http/read-artifact-preview";

import {
  ArrowDownTrayIcon,
  CheckCircleIcon,
  ChevronRightIcon,
  DocumentTextIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import { StarIcon } from "@heroicons/react/24/solid";
import clsx from "clsx";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { buttonRecipe } from "@/components/ui/primitives";
import { MarkdownRichView } from "@/components/workbench/markdown-rich-view";
import {
  inlineCodeSegments,
  markdownSectionTitles,
  parsePlanConsequences,
  planDecisionAnchorId,
  splitPlanDecisionQuestion,
} from "@/lib/flows/plan-review-view";
import { readArtifactPreview } from "@/lib/http/read-artifact-preview";

// Labels are passed in (the HITL controls own the `run` catalogue lookups and
// keep English fallbacks), so these panels stay usable from any surface.
export interface PlanReviewPanelLabels {
  planDecisionTitle?: string;
  planDecisionRecommendation?: string;
  planDecisionBlocking?: string;
  planDecisionPosition?: string;
  planDecisionPros?: string;
  planDecisionCons?: string;
  planDecisionSubmit?: string;
  planDecisionSelected?: string;
  planDecisionChoose?: string;
  planReviewAssumptions?: string;
  planReviewAssumptionsHint?: string;
  planReviewAssumptionImpact?: string;
  planReviewNextStepTitle?: string;
  planReviewDecisionsProgress?: string;
  planReviewDecisionsAfter?: string;
  planReviewDecisionAnswered?: string;
  planReviewDecisionCarried?: string;
  planReviewDecisionsResolvedTitle?: string;
  planReviewDecisionsResolved?: string;
  planReviewNoDecisions?: string;
  planReviewDocumentTitle?: string;
  planReviewDocumentSections?: string;
  planReviewDocumentExpand?: string;
  planReviewDocumentCollapse?: string;
  planReviewDocumentDownload?: string;
  planReviewDocumentLoading?: string;
  planReviewDocumentRestricted?: string;
  planReviewDocumentUnavailable?: string;
  planReviewDocumentClipped?: string;
}

function fill(
  template: string,
  tokens: Record<string, string | number>,
): string {
  return template.replace(/\$(\w+)/g, (match, token: string) =>
    token in tokens ? String(tokens[token]) : match,
  );
}

export function PlanInlineText({ text }: { text: string }): ReactElement {
  return (
    <>
      {inlineCodeSegments(text).map((segment, index) =>
        segment.code ? (
          <code
            key={index}
            className="rounded bg-ivory px-1 py-px font-mono text-[0.9em] text-ink [overflow-wrap:anywhere]"
          >
            {segment.text}
          </code>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </>
  );
}

function ConsequenceList({
  id,
  kind,
  items,
  label,
}: {
  id: string;
  kind: "pros" | "cons";
  items: string[];
  label: string;
}): ReactElement {
  return (
    <span className="grid gap-1">
      <span
        className={clsx(
          "font-mono text-[10px] font-semibold uppercase tracking-[0.08em]",
          kind === "pros" ? "text-good" : "text-danger",
        )}
        id={id}
      >
        {label}
      </span>
      <span aria-labelledby={id} className="grid gap-1" role="list">
        {items.map((item, index) => (
          <span
            key={index}
            className="flex gap-2 text-[12.5px] leading-[1.5] text-ink-2"
            role="listitem"
          >
            <span
              aria-hidden="true"
              className={clsx(
                "w-3 flex-none text-center font-mono font-bold",
                kind === "pros" ? "text-good" : "text-danger",
              )}
            >
              {kind === "pros" ? "+" : "−"}
            </span>
            <span className="min-w-0">
              <PlanInlineText text={item} />
            </span>
          </span>
        ))}
      </span>
    </span>
  );
}

// Phrasing content only: the consequences render inside the option's <label>.
export function PlanConsequences({
  idPrefix,
  text,
  labels,
}: {
  idPrefix: string;
  text: string;
  labels: PlanReviewPanelLabels;
}): ReactElement {
  const parsed = parsePlanConsequences(text);

  if (!parsed) {
    return (
      <span className="block text-[12.5px] leading-[1.5] text-ink-2">
        <PlanInlineText text={text} />
      </span>
    );
  }

  return (
    <span className="grid gap-2">
      {parsed.summary ? (
        <span className="block text-[12.5px] leading-[1.5] text-ink-2">
          <PlanInlineText text={parsed.summary} />
        </span>
      ) : null}
      {parsed.pros.length > 0 ? (
        <ConsequenceList
          id={`${idPrefix}-pros`}
          items={parsed.pros}
          kind="pros"
          label={labels.planDecisionPros ?? "Pros"}
        />
      ) : null}
      {parsed.cons.length > 0 ? (
        <ConsequenceList
          id={`${idPrefix}-cons`}
          items={parsed.cons}
          kind="cons"
          label={labels.planDecisionCons ?? "Cons"}
        />
      ) : null}
    </span>
  );
}

export function PlanDecisionCard({
  view,
  position,
  disabled,
  compact,
  labels,
  onSubmit,
}: {
  view: PlanReviewDecisionView;
  position?: { index: number; total: number } | null;
  disabled: boolean;
  compact?: boolean;
  labels: PlanReviewPanelLabels;
  onSubmit: (optionId: string) => void;
}): ReactElement {
  const baseId = useId();
  const [choice, setChoice] = useState<string | null>(
    view.recommendation ?? null,
  );
  const selected = view.options.find((option) => option.id === choice) ?? null;
  const { headline, details } = splitPlanDecisionQuestion(view.question);
  const questionId = `${baseId}-question`;

  return (
    <div
      className={clsx(
        "flex scroll-mt-24 flex-col",
        compact ? "gap-2.5" : "gap-3.5",
      )}
      data-testid="plan-decision-card"
      id={view.decisionId ? planDecisionAnchorId(view.decisionId) : undefined}
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-amber">
          {labels.planDecisionTitle ?? "Plan decision"}
          {position ? (
            <span className="text-mute">
              {" · "}
              {fill(labels.planDecisionPosition ?? "$n of $m", {
                n: position.index,
                m: position.total,
              })}
            </span>
          ) : null}
        </p>
        <span className="rounded-full border border-[color-mix(in_oklab,var(--attention)_45%,var(--line))] bg-attention-soft px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-attention">
          {labels.planDecisionBlocking ?? "Blocks approval"}
        </span>
      </div>

      <div className="grid gap-1.5">
        <h3
          className={clsx(
            "font-semibold leading-[1.4] text-ink",
            compact ? "text-[14px]" : "text-[15.5px]",
          )}
          id={questionId}
        >
          <PlanInlineText text={headline} />
        </h3>
        {details ? (
          <p className="text-[13px] leading-[1.55] text-ink-2">
            <PlanInlineText text={details} />
          </p>
        ) : null}
      </div>

      <div
        aria-labelledby={questionId}
        className="grid gap-2"
        role="radiogroup"
      >
        {view.options.map((option) => {
          const inputId = `${baseId}-${option.id}`;
          const checked = selected?.id === option.id;
          const recommended = view.recommendation === option.id;

          return (
            <label
              key={option.id}
              className={clsx(
                "flex gap-3 rounded-[10px] border px-3.5 py-3 transition-colors",
                checked
                  ? "border-amber bg-[color-mix(in_oklab,var(--amber-soft)_55%,var(--paper))] shadow-[inset_0_0_0_1px_var(--amber)]"
                  : "border-line bg-paper hover:border-amber-line",
                disabled ? "cursor-not-allowed opacity-70" : "cursor-pointer",
              )}
              data-testid={`plan-decision-option-${option.id}`}
              htmlFor={inputId}
            >
              <input
                aria-describedby={`${inputId}-consequences`}
                aria-labelledby={`${inputId}-label`}
                checked={checked}
                className="mt-[3px] h-4 w-4 flex-none accent-amber"
                disabled={disabled}
                id={inputId}
                name={`${baseId}-choice`}
                type="radio"
                value={option.id}
                onChange={() => setChoice(option.id)}
              />
              <span className="grid min-w-0 flex-1 gap-2">
                <span
                  className="flex flex-wrap items-start gap-x-2 gap-y-1"
                  id={`${inputId}-label`}
                >
                  <span className="min-w-0 flex-1 text-[13.5px] font-semibold leading-[1.45] text-ink">
                    <PlanInlineText text={option.label} />
                  </span>
                  {recommended ? (
                    <span
                      className="inline-flex flex-none items-center gap-1 rounded-full bg-amber px-2 py-[3px] font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-on-amber"
                      data-testid="plan-decision-recommended"
                    >
                      <StarIcon aria-hidden="true" className="h-3 w-3" />
                      {labels.planDecisionRecommendation ?? "Recommended"}
                    </span>
                  ) : null}
                </span>
                <span id={`${inputId}-consequences`}>
                  <PlanConsequences
                    idPrefix={inputId}
                    labels={labels}
                    text={option.consequences}
                  />
                </span>
              </span>
            </label>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          data-testid="plan-decision-submit"
          disabled={disabled || selected === null}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => {
            if (selected) onSubmit(selected.id);
          }}
        >
          {labels.planDecisionSubmit ?? "Answer"}
        </Button>
        <p
          aria-live="polite"
          className="min-w-0 flex-1 text-[12px] leading-[1.45] text-mute"
        >
          {selected ? (
            <>
              {labels.planDecisionSelected ?? "Your choice:"}{" "}
              <span className="font-semibold text-ink-2">
                <PlanInlineText text={selected.label} />
              </span>
            </>
          ) : (
            (labels.planDecisionChoose ?? "Choose an option")
          )}
        </p>
      </div>
    </div>
  );
}

export function PlanReviewOverview({
  parent,
  pendingDecisionIds,
  labels,
}: {
  parent: PlanReviewParentView;
  pendingDecisionIds?: readonly string[] | null;
  labels: PlanReviewPanelLabels;
}): ReactElement {
  if (parent.decisionCount === 0) {
    return (
      <p
        className="rounded-[10px] border border-line bg-paper px-3.5 py-2.5 text-[12.5px] leading-[1.5] text-ink-2"
        data-testid="plan-review-next-step"
      >
        {labels.planReviewNoDecisions ??
          "Read the plan and its assumptions, then approve it or request rework with a comment."}
      </p>
    );
  }

  const pending = pendingDecisionIds ? new Set(pendingDecisionIds) : null;
  const answered = pending
    ? Math.max(0, parent.decisionCount - pending.size)
    : 0;
  // Every decision kept its answer from the previous round: nothing is asked
  // again, so the next step is reading and approving the plan.
  const resolved = pending !== null && pending.size === 0;

  return (
    <div
      className={
        resolved
          ? "rounded-[10px] border border-line bg-paper px-3.5 py-3"
          : "rounded-[10px] border border-[color-mix(in_oklab,var(--attention)_40%,var(--line))] bg-attention-soft px-3.5 py-3"
      }
      data-state={resolved ? "resolved" : "open"}
      data-testid="plan-review-next-step"
    >
      <div className="flex flex-wrap items-center gap-2">
        {resolved ? (
          <CheckCircleIcon
            aria-hidden="true"
            className="h-4 w-4 flex-none text-good"
          />
        ) : (
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="h-4 w-4 flex-none text-attention"
          />
        )}
        <p className="text-[13.5px] font-semibold leading-[1.4] text-ink">
          {resolved
            ? (labels.planReviewDecisionsResolvedTitle ??
              "All plan decisions are answered")
            : (labels.planReviewNextStepTitle ??
              "First answer the plan decisions")}
        </p>
        <span className="ml-auto rounded-full border border-line bg-paper px-2 py-[2px] font-mono text-[10.5px] font-semibold text-ink-2">
          {fill(labels.planReviewDecisionsProgress ?? "$n of $m answered", {
            n: answered,
            m: parent.decisionCount,
          })}
        </span>
      </div>
      <p className="mt-1.5 text-[12.5px] leading-[1.5] text-ink-2">
        {resolved
          ? (labels.planReviewDecisionsResolved ??
            "Your answers from the previous round were kept, so nothing is asked again. Read the plan, then approve it or request rework with a comment.")
          : (labels.planReviewDecisionsAfter ??
            "After the last answer the plan is sent back for rework with your answers, then returns here for review. You approve the new version.")}
      </p>
      {parent.decisions.length > 0 ? (
        <ol className="mt-2.5 grid gap-1">
          {parent.decisions.map((decision, index) => {
            const open = pending ? pending.has(decision.id) : true;
            const { headline } = splitPlanDecisionQuestion(decision.question);

            return (
              <li
                key={decision.id}
                className="flex gap-2 text-[12.5px] leading-[1.45]"
              >
                <span className="w-5 flex-none text-right font-mono text-[11px] leading-[1.6] text-mute">
                  {index + 1}.
                </span>
                {open ? (
                  <a
                    className="group inline-flex min-w-0 items-start gap-1 text-ink hover:text-amber-2"
                    href={`#${planDecisionAnchorId(decision.id)}`}
                  >
                    <span className="min-w-0 underline decoration-amber-line underline-offset-2 group-hover:decoration-amber">
                      <PlanInlineText text={headline} />
                    </span>
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="mt-[3px] h-3.5 w-3.5 flex-none text-mute"
                    />
                  </a>
                ) : (
                  <span className="inline-flex min-w-0 items-start gap-1 text-mute">
                    <CheckCircleIcon
                      aria-hidden="true"
                      className="mt-[2px] h-3.5 w-3.5 flex-none text-good"
                    />
                    <span className="sr-only">
                      {labels.planReviewDecisionAnswered ?? "Answered"}:
                    </span>
                    <span className="min-w-0">
                      <PlanInlineText text={headline} />
                      {decision.carriedLabel ? (
                        <span
                          className="ml-1 text-ink-2"
                          data-testid="plan-review-carried-answer"
                        >
                          {labels.planReviewDecisionCarried ??
                            "Kept from the previous round:"}{" "}
                          <PlanInlineText text={decision.carriedLabel} />
                        </span>
                      ) : null}
                    </span>
                  </span>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}
    </div>
  );
}

export function PlanReviewAssumptions({
  assumptions,
  labels,
}: {
  assumptions: PlanReviewAssumptionView[];
  labels: PlanReviewPanelLabels;
}): ReactElement | null {
  if (assumptions.length === 0) return null;

  return (
    <section
      className="rounded-[10px] border border-line bg-paper"
      data-testid="plan-review-assumptions"
    >
      <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1 border-b border-line px-3.5 py-2.5">
        <h3 className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
          {labels.planReviewAssumptions ?? "Assumptions"}
        </h3>
        <span className="rounded-full border border-line bg-ivory px-1.5 font-mono text-[10px] font-bold text-ink-2">
          {assumptions.length}
        </span>
        <span className="text-[12px] text-mute">
          {labels.planReviewAssumptionsHint ??
            "accepted as written on approval; open one to see the reasoning"}
        </span>
      </header>
      <ol className="divide-y divide-line-soft">
        {assumptions.map((assumption, index) => (
          <li key={assumption.id}>
            <details className="group">
              <summary className="flex cursor-pointer list-none items-start gap-2.5 px-3.5 py-2 hover:bg-[color-mix(in_oklab,var(--ivory)_45%,var(--paper))] [&::-webkit-details-marker]:hidden">
                <ChevronRightIcon
                  aria-hidden="true"
                  className="mt-[3px] h-3.5 w-3.5 flex-none text-mute transition-transform group-open:rotate-90"
                />
                <span className="w-5 flex-none font-mono text-[11px] leading-[1.6] text-mute">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 text-[13px] font-semibold leading-[1.45] text-ink">
                  <PlanInlineText text={assumption.defaultLabel} />
                </span>
              </summary>
              <div className="grid gap-1.5 pb-3 pl-[4.25rem] pr-3.5">
                <p className="text-[12.5px] leading-[1.55] text-ink-2">
                  <PlanInlineText text={assumption.statement} />
                </p>
                <p className="text-[12px] leading-[1.5] text-mute">
                  <span className="font-semibold text-ink-2">
                    {labels.planReviewAssumptionImpact ?? "Impact"}:
                  </span>{" "}
                  <PlanInlineText text={assumption.impact} />
                </p>
              </div>
            </details>
          </li>
        ))}
      </ol>
    </section>
  );
}

function documentStatusText(
  preview: ArtifactPreview,
  labels: PlanReviewPanelLabels,
): string {
  if (preview.state === "loading")
    return labels.planReviewDocumentLoading ?? "Loading the plan…";
  if (preview.state === "restricted")
    return (
      labels.planReviewDocumentRestricted ??
      "You do not have access to the plan's content."
    );

  return (
    labels.planReviewDocumentUnavailable ??
    "The plan document is unavailable right now."
  );
}

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

// The immutable `plan-document` snapshot the review was opened for, rendered as
// markdown through the bounded artifact preview the payload route serves.
export function PlanReviewDocument({
  runId,
  artifactId,
  canRead,
  labels,
}: {
  runId: string;
  artifactId: string;
  canRead: boolean;
  labels: PlanReviewPanelLabels;
}): ReactElement {
  const [preview, setPreview] = useState<ArtifactPreview>(
    canRead ? { state: "loading" } : { state: "restricted" },
  );
  const [expanded, setExpanded] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const url = `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/payload`;
  const text = preview.state === "ready" ? preview.text : "";
  const sections = useMemo(() => markdownSectionTitles(text), [text]);

  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();

    void readArtifactPreview(url, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setPreview(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPreview({ state: "unavailable" });
      });

    return () => controller.abort();
  }, [canRead, url]);

  function jumpTo(index: number, title: string): void {
    const article = bodyRef.current?.querySelector<HTMLElement>(
      '[data-testid="markdown-rich-view"]',
    );

    if (!article) return;
    const headings = Array.from(article.querySelectorAll<HTMLElement>("h2"));
    const target =
      headings.find((heading) => heading.textContent?.trim() === title) ??
      headings[index];

    if (!target) return;
    const behavior = window.matchMedia(REDUCED_MOTION).matches
      ? "auto"
      : "smooth";

    if (expanded) {
      target.scrollIntoView({ behavior, block: "start" });
    } else {
      article.scrollTo({
        top:
          article.scrollTop +
          target.getBoundingClientRect().top -
          article.getBoundingClientRect().top -
          8,
        behavior,
      });
    }
  }

  const title = labels.planReviewDocumentTitle ?? "Plan document";

  return (
    <section className="grid gap-2" data-testid="plan-review-document">
      <header className="flex flex-wrap items-center gap-2">
        <DocumentTextIcon
          aria-hidden="true"
          className="h-4 w-4 flex-none text-amber"
        />
        <h3 className="text-[13.5px] font-semibold text-ink">{title}</h3>
        {preview.state === "ready" ? (
          <span className="ml-auto flex flex-wrap items-center gap-2">
            <Button
              aria-expanded={expanded}
              data-testid="plan-review-document-toggle"
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => setExpanded(!expanded)}
            >
              {expanded
                ? (labels.planReviewDocumentCollapse ?? "Collapse")
                : (labels.planReviewDocumentExpand ?? "Expand")}
            </Button>
            <a
              download
              className={buttonRecipe({ variant: "secondary", size: "sm" })}
              href={url}
            >
              <ArrowDownTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {labels.planReviewDocumentDownload ?? "Download .md"}
            </a>
          </span>
        ) : null}
      </header>
      {preview.state === "ready" ? (
        <>
          {sections.length > 1 ? (
            <nav
              aria-label={labels.planReviewDocumentSections ?? "Plan sections"}
              className="flex flex-wrap gap-1.5"
            >
              {sections.map((section, index) => (
                <button
                  key={`${index}:${section}`}
                  className="rounded-full border border-line bg-paper px-2.5 py-[3px] text-[11.5px] leading-[1.4] text-ink-2 hover:border-amber-line hover:text-ink"
                  type="button"
                  onClick={() => jumpTo(index, section)}
                >
                  {section}
                </button>
              ))}
            </nav>
          ) : null}
          {preview.clipped ? (
            <p className="text-[12px] text-mute">
              {labels.planReviewDocumentClipped ??
                "Only the beginning of a long plan is shown. Download it to read everything."}
            </p>
          ) : null}
          <div ref={bodyRef} className="min-w-0">
            <MarkdownRichView
              images="omit"
              maxHeightClassName={expanded ? "max-h-none" : "max-h-[480px]"}
              path="plan-document.md"
              regionLabel={title}
              source={text}
            />
          </div>
        </>
      ) : (
        <p
          className={clsx(
            "rounded-[8px] border border-line bg-paper px-3.5 py-2.5 text-[12.5px]",
            preview.state === "loading" ? "text-mute" : "text-ink-2",
          )}
          role="status"
        >
          {documentStatusText(preview, labels)}
        </p>
      )}
    </section>
  );
}
