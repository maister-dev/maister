import type { ReactElement, ReactNode } from "react";
import type { PromotionOperationInput } from "@/lib/runs/promotion-operation";

import Link from "next/link";
import clsx from "clsx";
import {
  ArrowLeftIcon,
  CodeBracketSquareIcon,
  CurrencyDollarIcon,
} from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { ConversationEntry } from "@/components/agents/conversation-entry";
import { conversationBase } from "@/components/agents/conversation-request";
import {
  PrStateChip,
  type PrState,
  type PrStateChipLabels,
} from "@/components/pr-state-chip";
import { RunHeaderPromotionAction } from "@/components/runs/run-header-promotion-action";
import { MarkdownBody } from "@/components/social/markdown-body";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";

const headerLinkClass =
  "inline-flex items-center gap-1.5 rounded-[6px] border border-line bg-paper px-2.5 py-1.5 font-mono text-[11px] font-semibold text-ink-2 hover:bg-ivory focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-4";

export interface RunHeaderChangeSummary {
  fileCount: number;
  additions: number;
  deletions: number;
  dirty?: boolean;
  unavailable?: boolean;
}

export interface RunHeaderLabels {
  runStatus: string;
  branch: string;
  changes: string;
  changesUnavailable: string;
  changedFiles: string;
  openInspector: string;
  closeInspector: string;
  // The collapsible "Task" disclosure summary (task prompt block).
  task: string;
  // Cost-budget governance warn badge — `$pct`-token template (house pattern).
  // Optional so non-run-detail consumers (no budget signal) keep compiling.
  budgetWarn?: string;
  // ADR-183: why a `Pending` run waits, when it is not the plain cap queue.
  queueReason?: string;
  review?: string;
  promote?: string;
  promotionStarted?: string;
  targetDrift?: string;
  // ADR-140 PR-state chip labels. Optional so non-run-detail consumers (no PR
  // signal) keep compiling; the chip renders only when present.
  prChip?: PrStateChipLabels;
}

export interface RunHeaderProps {
  title: string;
  liveness?: ReactNode;
  // Eyebrow above the title: `flow › current node` for flow runs.
  subtitle?: string;
  // KEY-N reference chip beside the status badge (null for scratch runs).
  keyRef?: string | null;
  // Task detail href; turns the KEY-N chip into a link to the task page.
  taskHref?: string | null;
  agentHistory?: {
    href: string;
    label: string;
    taskWork?: { href: string; label: string };
    discussion?: { slug: string; agentId: string; taskId: string; kind: "completed_attempt" | "settled_run" };
  };
  projectHref?: string | null;
  projectLabel?: string | null;
  // The launching task's prompt, rendered as a collapsible Markdown block.
  taskPrompt?: string | null;
  status: string;
  policyBadge?: ReactNode;
  stopControl?: ReactNode;
  branch?: string | null;
  targetBranch?: string | null;
  // ADR-140 PR lifecycle: provider PR state + conflict flag for the header chip.
  prState?: PrState | null;
  prHasConflicts?: boolean | null;
  // ADR-141: the chip's reopen affordance is disabled without it. NOT taken from
  // `promotionOperation` — that is only built for a promotable Review run, and
  // reopen exists precisely for a DONE one.
  runId?: string;
  // Whether the viewer may reopen (= canAct). Reopen is a `promoteRun` (member)
  // route while this header renders for `readBoard` (viewer), so a viewer must
  // get the chip's disabled affordance rather than a button that 403s.
  canReopen?: boolean;
  changeSummary?: RunHeaderChangeSummary | null;
  changesHref?: string | null;
  // Derived run-scope budget warn signal (null = no badge).
  budgetStatus?: { warn: boolean; pct: number } | null;
  inspectorOpen: boolean;
  hideChangeSummary?: boolean;
  reviewHref?: string | null;
  promotionOperation?: (PromotionOperationInput & { runId: string }) | null;
  labels: RunHeaderLabels;
  onToggleInspector?: () => void;
  inspectorDisabledReason?: string;
}

export function formatRunChangeSummary(
  summary: RunHeaderChangeSummary | null | undefined,
  labels: Pick<
    RunHeaderLabels,
    "changedFiles" | "changes" | "changesUnavailable"
  >,
): string {
  if (!summary || summary.unavailable) return labels.changesUnavailable;

  return `${summary.fileCount} ${labels.changedFiles} | +${summary.additions} -${summary.deletions}`;
}

function runStatusTone(status: string): StatusChipTone {
  if (status === "Done") return "good";
  if (status === "Crashed" || status === "Failed") return "danger";
  if (status === "NeedsInput" || status === "NeedsInputIdle") {
    return "attention";
  }

  return "neutral";
}

export function RunHeader({
  title,
  liveness,
  subtitle,
  keyRef,
  taskHref,
  agentHistory,
  projectHref,
  projectLabel,
  taskPrompt,
  status,
  policyBadge,
  stopControl,
  branch,
  targetBranch,
  prState,
  prHasConflicts,
  runId,
  canReopen,
  changeSummary,
  changesHref,
  budgetStatus,
  inspectorOpen,
  hideChangeSummary,
  reviewHref,
  promotionOperation,
  labels,
  onToggleInspector,
  inspectorDisabledReason,
}: RunHeaderProps): ReactElement {
  const changes = `${labels.changes}: ${formatRunChangeSummary(changeSummary, labels)}`;
  const changeSummaryProps = {
    "data-dirty": changeSummary?.dirty ? "true" : "false",
    "data-testid": "run-header-change-summary",
  };
  const budgetBadge =
    budgetStatus?.warn && labels.budgetWarn
      ? labels.budgetWarn.replace("$pct", String(budgetStatus.pct))
      : null;

  return (
    <header
      className="flex flex-col gap-3 border-b border-line pb-4"
      data-testid="run-header"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {projectHref && projectLabel ? (
          <Link
            className={clsx(headerLinkClass, "shrink-0")}
            data-testid="run-header-project-link"
            href={projectHref}
          >
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
            {projectLabel}
          </Link>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {!hideChangeSummary ? (
            changesHref && changeSummary && !changeSummary.unavailable ? (
              <Link
                {...changeSummaryProps}
                className={headerLinkClass}
                href={changesHref}
              >
                <CodeBracketSquareIcon
                  aria-hidden="true"
                  className="size-3.5"
                />
                {changes}
              </Link>
            ) : (
              <span
                {...changeSummaryProps}
                className="px-2.5 py-1.5 font-mono text-[11px] text-mute"
              >
                {changes}
              </span>
            )
          ) : null}
          {reviewHref &&
          promotionOperation &&
          labels.promote &&
          labels.promotionStarted &&
          labels.targetDrift ? (
            <RunHeaderPromotionAction
              labels={{
                promote: labels.promote,
                started: labels.promotionStarted,
                targetDrift: labels.targetDrift,
              }}
              operation={promotionOperation}
              reviewHref={reviewHref}
            />
          ) : reviewHref && labels.review ? (
            <Link
              className="rounded-[6px] border border-line bg-paper px-2.5 py-1.5 font-mono text-[11px] font-semibold text-ink-2 hover:bg-ivory"
              data-testid="run-header-review"
              href={reviewHref}
            >
              {labels.review}
            </Link>
          ) : null}
          <Button
            aria-expanded={inspectorOpen}
            data-testid="run-header-inspector-toggle"
            disabled={!!inspectorDisabledReason}
            size="sm"
            title={inspectorDisabledReason}
            type="button"
            variant="secondary"
            onClick={onToggleInspector}
          >
            {inspectorOpen ? labels.closeInspector : labels.openInspector}
          </Button>
        </div>
      </div>
      <div className="min-w-0">
        {subtitle ? (
          <p
            className="mb-1 truncate font-mono text-[11px] uppercase tracking-[0.06em] text-mute"
            data-testid="run-header-eyebrow"
          >
            {subtitle}
          </p>
        ) : null}
        <div className="mb-2 flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap">
          <StatusChip
            casing="normal"
            data-testid="run-header-status"
            size="md"
            tone={runStatusTone(status)}
          >
            {labels.runStatus}: {status}
          </StatusChip>
          {policyBadge}
          {status === "Pending" && labels.queueReason ? (
            <StatusChip
              casing="normal"
              data-testid="run-header-queue-reason"
              size="md"
              tone="attention"
            >
              <span aria-hidden>▲</span>
              {labels.queueReason}
            </StatusChip>
          ) : null}
          {keyRef ? (
            <StatusChip
              className="px-1.5 font-bold tracking-[0.04em] text-ink-2"
              data-testid="run-header-keyref"
              href={taskHref ?? undefined}
              shape="tag"
              size="md"
              tone="muted"
            >
              {keyRef}
            </StatusChip>
          ) : null}
          {branch ? (
            <details className="relative min-w-0 max-w-full font-mono text-[11px] text-mute">
              <summary className="truncate" data-testid="run-header-branch">
                {labels.branch}: {branch}
                {targetBranch ? ` -> ${targetBranch}` : ""}
              </summary>
              <div className="absolute left-0 z-20 w-max max-w-[min(70vw,32rem)] wrap-anywhere rounded-md border border-line bg-paper p-2 text-ink">
                {branch}
                {targetBranch ? ` -> ${targetBranch}` : ""}
              </div>
            </details>
          ) : null}
          {budgetBadge ? (
            <StatusChip
              casing="normal"
              data-testid="run-header-budget-warn"
              size="md"
              tone="attention"
            >
              <CurrencyDollarIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {budgetBadge}
            </StatusChip>
          ) : null}
          {labels.prChip ? (
            <PrStateChip
              labels={labels.prChip}
              prHasConflicts={prHasConflicts ?? null}
              prState={prState ?? null}
              runId={canReopen === false ? undefined : runId}
            />
          ) : null}
          {stopControl ? (
            <div className="ml-auto min-w-0 max-w-full shrink-0">
              {stopControl}
            </div>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="m-0 min-w-0 wrap-anywhere font-sans text-[22px] font-bold leading-tight text-ink md:text-[26px]">
            {title}
          </h1>
          {liveness}
        </div>
        {agentHistory ? (
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-mute">
            {agentHistory.taskWork ? (
              <Link className="underline" href={agentHistory.taskWork.href}>
                {agentHistory.taskWork.label}
              </Link>
            ) : null}
            <Link className="underline" href={agentHistory.href}>
              {agentHistory.label}
            </Link>
            {agentHistory.discussion && runId ? (
              <ConversationEntry
                base={conversationBase(
                  agentHistory.discussion.slug,
                  agentHistory.discussion.agentId,
                )}
                id={`run-discuss-${runId}`}
                scope={{
                  kind: agentHistory.discussion.kind,
                  taskId: agentHistory.discussion.taskId,
                  runId,
                }}
                scopeLabels={{ runLabel: title }}
              />
            ) : null}
          </div>
        ) : null}
        {taskPrompt ? (
          <details
            className="group mt-2 max-w-[760px]"
            data-testid="run-header-task"
          >
            <summary className="inline-flex select-none items-center gap-1 font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-mute hover:text-ink">
              <span className="transition-transform group-open:rotate-90">
                ›
              </span>
              {labels.task}
            </summary>
            <div className="mt-2">
              <MarkdownBody text={taskPrompt} />
            </div>
          </details>
        ) : null}
      </div>
    </header>
  );
}
