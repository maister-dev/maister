"use client";

import type { RunTiming } from "@/lib/runs/run-timing";
import type { RunMemoryContextView } from "@/components/runs/run-memory-summary";
import type { ComponentType, ReactElement, ReactNode } from "react";

import { createElement, useLayoutEffect, useState } from "react";
import {
  ArchiveBoxIcon,
  ArrowPathIcon,
  ArrowRightCircleIcon,
  ArrowsRightLeftIcon,
  ArrowUpTrayIcon,
  CameraIcon,
  ChatBubbleLeftRightIcon,
  ChevronRightIcon,
  DocumentTextIcon,
  EyeIcon,
  RocketLaunchIcon,
  StopIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";

import { RunMemorySummary } from "@/components/runs/run-memory-summary";
import { RunTimingFacts } from "@/components/runs/run-timing-detail";
import { useRunPeek } from "@/components/runs/run-peek-controller";
import { Tabs } from "@/components/navigation/tabs";
import {
  RunInspectorChildRunsList,
  type RunInspectorChildRun,
  type RunInspectorChildRunsLabels,
} from "@/components/runs/run-inspector-child-runs-list";
import {
  buildRunDiffFileHref,
  buildRunFileHref,
} from "@/lib/runs/run-query-state";

export type {
  RunInspectorChildRun,
  RunInspectorChildRunsLabels,
} from "@/components/runs/run-inspector-child-runs-list";

type InspectorIcon = ComponentType<{ className?: string }>;

const ACTION_ICONS: Record<string, InspectorIcon> = {
  stop: StopIcon,
  recover: ArrowPathIcon,
  snapshotCommit: CameraIcon,
  exportBranch: ArrowUpTrayIcon,
  handoffBranch: ArrowRightCircleIcon,
  promote: RocketLaunchIcon,
  promotePullRequest: ArrowsRightLeftIcon,
  archive: ArchiveBoxIcon,
  drop: TrashIcon,
  discard: TrashIcon,
  reviewChanges: EyeIcon,
  viewUncommittedDiff: DocumentTextIcon,
  openPendingInput: ChatBubbleLeftRightIcon,
  openAgentChat: ChatBubbleLeftRightIcon,
};

// Cleanup actions that destroy or detach work — rendered in a separate,
// danger-toned group below the divider (T5.1).
const DANGER_ACTIONS: ReadonlySet<string> = new Set([
  "drop",
  "discard",
  "archive",
]);

function actionIcon(id: string): InspectorIcon {
  return ACTION_ICONS[id] ?? ChevronRightIcon;
}

export type RunInspectorTab = "overview" | "changes" | "flow" | "actions";

export interface RunInspectorFact {
  label: string;
  value: string;
}

export interface RunInspectorChangeFile {
  path: string;
  oldPath?: string;
  status: string;
  additions: number;
  deletions: number;
  binary?: boolean;
}

export interface RunInspectorChangeSummary {
  fileCount: number;
  additions: number;
  deletions: number;
  dirty?: boolean;
  unavailable?: boolean;
  unavailableReason?: string;
  files: RunInspectorChangeFile[];
}

export interface RunInspectorFlowNode {
  id: string;
  label: string;
  status: string;
  current?: boolean;
  durationLabel?: string | null;
  tokenLabel?: string | null;
}

export interface RunInspectorFlowSummary {
  title: string;
  subtitle?: string | null;
  nodes: RunInspectorFlowNode[];
}

export interface RunInspectorAction {
  id: string;
  label: string;
  description?: string | null;
  href?: string | null;
  disabled?: boolean;
  disabledReason?: string | null;
}

export interface RunInspectorLabels {
  overview: string;
  changes: string;
  flow: string;
  actions: string;
  noChanges: string;
  unavailable: string;
  viewDiff: string;
  viewSource: string;
  binary: string;
  disabled: string;
  stale: string;
}

export interface RunInspectorProps {
  runId: string;
  labels: RunInspectorLabels;
  facts: RunInspectorFact[];
  // ADR-208: Execution with its breakdown button, rendered after the facts.
  timing?: { label: string; value: RunTiming } | null;
  changeSummary: RunInspectorChangeSummary | null;
  flowSummary?: RunInspectorFlowSummary | null;
  // Run-detail transparency (T-C1): capability/settings blocks relocated out of
  // the run-detail center into the Flow tab. Server-rendered slot.
  flowExtras?: ReactNode;
  isolation?: ReactNode;
  actions: RunInspectorAction[];
  pathname?: string;
  search?: string;
  // T5.4: the live wrapper sets this when a change-summary re-fetch failed; the
  // changes tab then shows a "may be stale" badge over the last good snapshot.
  stale?: boolean;
  // M37 Phase 6 (ADR-098): an orchestrator run's spawned run-tree children. The
  // expandable "Spawned runs (N)" section renders only when non-empty.
  childRuns?: RunInspectorChildRun[];
  childRunsLabels?: RunInspectorChildRunsLabels;
  initialMemoryContext?: RunMemoryContextView | null;
  memorySummaryEnabled?: boolean;
  runStatus?: string;
}

const TABS: readonly RunInspectorTab[] = [
  "overview",
  "changes",
  "flow",
  "actions",
];

function changeStatusClass(status: string): string {
  if (status === "A") return "text-emerald-700";
  if (status === "D") return "text-red-700";
  if (status === "R") return "text-blue-700";

  return "text-ink-2";
}

function summaryText(summary: RunInspectorChangeSummary | null): string {
  if (!summary || summary.unavailable) return "";

  return `${summary.fileCount} files | +${summary.additions} -${summary.deletions}`;
}

function InspectorActionItem({
  action,
  labels,
  danger = false,
}: {
  action: RunInspectorAction;
  labels: RunInspectorLabels;
  danger?: boolean;
}): ReactElement {
  const reasonId = `run-inspector-action-${action.id}-reason`;

  return (
    <li
      className={clsx(
        "flex items-start gap-2 rounded-[6px] border bg-paper p-2",
        danger ? "border-danger/40" : "border-line",
      )}
      data-disabled={action.disabled ? "true" : "false"}
      data-testid="run-inspector-action"
    >
      {createElement(actionIcon(action.id), {
        className: clsx(
          "mt-0.5 h-3.5 w-3.5 shrink-0",
          danger ? "text-danger" : "text-mute",
        ),
      })}
      <div className="min-w-0">
        {/* C34: a disabled item still opens its panel section, so the link is
            never `aria-disabled` — its reason describes it instead. */}
        <a
          aria-describedby={action.disabled ? reasonId : undefined}
          className={clsx(
            "text-[13px] font-semibold hover:underline",
            danger ? "text-danger" : "text-ink",
            action.disabled && "opacity-70",
          )}
          href={action.href ?? undefined}
        >
          {action.label}
        </a>
        {action.description ? (
          <p className="m-0 mt-1 text-[12px] text-mute">{action.description}</p>
        ) : null}
        {action.disabled ? (
          <p className="m-0 mt-1 font-mono text-[10px] text-mute" id={reasonId}>
            {action.disabledReason ?? labels.disabled}
          </p>
        ) : null}
      </div>
    </li>
  );
}

export function RunInspector({
  runId,
  labels,
  facts,
  timing = null,
  changeSummary,
  flowSummary,
  flowExtras,
  isolation,
  actions,
  pathname = `/runs/${runId}`,
  search = "",
  stale = false,
  childRuns,
  childRunsLabels,
  initialMemoryContext,
  memorySummaryEnabled = false,
  runStatus,
}: RunInspectorProps): ReactElement {
  const peekAvailable = useRunPeek() !== null;
  const [activeTab, setActiveTab] = useState<RunInspectorTab>("overview");

  useLayoutEffect(() => {
    const restore = () => {
      const saved = window.history.state?.runInspector;
      setActiveTab(saved?.runId === runId && TABS.includes(saved.tab) ? saved.tab : "overview");
    };

    restore();
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, [runId]);

  function selectTab(tab: RunInspectorTab): void {
    setActiveTab(tab);
    window.history.replaceState(
      { ...window.history.state, runInspector: { runId, tab } }, "",
    );
  }
  const changeText = summaryText(changeSummary);
  // ADR-181 C34: only actions with a target are listed, each as a link; a
  // control with no deep link (stop, promote, archive, drop) lives on the page.
  const linked = actions.filter((action) => Boolean(action.href));
  const dangerActions = linked.filter((action) =>
    DANGER_ACTIONS.has(action.id),
  );
  const normalActions = linked.filter(
    (action) => !DANGER_ACTIONS.has(action.id),
  );

  return (
    <section
      aria-label="Run inspector"
      className="flex flex-col gap-3"
      data-testid="run-inspector"
    >
      <Tabs
        activeKey={activeTab}
        items={TABS.map((tab) => ({ key: tab, label: labels[tab] }))}
        layout="fill"
        onSelect={(key) => selectTab(key as RunInspectorTab)}
      />

      {childRuns &&
      (childRuns.length > 0 || peekAvailable) &&
      childRunsLabels ? (
        <RunInspectorChildRunsList
          childRuns={childRuns}
          labels={childRunsLabels}
        />
      ) : null}

      <div hidden={activeTab !== "overview"} role="tabpanel">
        {isolation}
        <dl className="m-0 flex flex-col gap-2">
          {facts.map((fact) => (
            <div
              key={fact.label}
              className="rounded-[6px] border border-line bg-paper p-2"
              data-testid="run-inspector-fact"
            >
              <dt className="font-mono text-[10px] uppercase text-mute">
                {fact.label}
              </dt>
              <dd className="m-0 truncate text-[13px] text-ink">
                {fact.value}
              </dd>
            </div>
          ))}
          {timing ? (
            <div
              className="rounded-[6px] border border-line bg-paper p-2"
              data-testid="run-inspector-fact"
            >
              <dt className="font-mono text-[10px] uppercase text-mute">
                {timing.label}
              </dt>
              <dd className="m-0 text-[13px] text-ink">
                <RunTimingFacts
                  testId="run-header-timing"
                  timing={timing.value}
                />
              </dd>
            </div>
          ) : null}
        </dl>
        {activeTab === "overview" && (initialMemoryContext !== undefined || memorySummaryEnabled) ? (
          <RunMemorySummary
            initialMemoryContext={initialMemoryContext}
            runId={runId}
            runStatus={runStatus}
          />
        ) : null}
      </div>

      <div hidden={activeTab !== "changes"} role="tabpanel">
        {stale ? (
          <p
            className="mb-2 rounded-[6px] border border-amber-line bg-amber-soft px-2 py-1 font-mono text-[10px] text-amber"
            data-testid="run-inspector-stale"
            role="status"
          >
            {labels.stale}
          </p>
        ) : null}
        {!changeSummary || changeSummary.unavailable ? (
          <p
            className="rounded-[6px] border border-line bg-paper p-3 text-[12px] text-mute"
            data-testid="run-inspector-changes-unavailable"
          >
            {changeSummary?.unavailableReason ?? labels.unavailable}
          </p>
        ) : changeSummary.files.length === 0 ? (
          <p
            className="rounded-[6px] border border-line bg-paper p-3 text-[12px] text-mute"
            data-testid="run-inspector-changes-empty"
          >
            {labels.noChanges}
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <p
              className="m-0 font-mono text-[11px] text-ink-2"
              data-dirty={changeSummary.dirty ? "true" : "false"}
              data-testid="run-inspector-change-total"
            >
              {changeText}
            </p>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {changeSummary.files.map((file) => {
                const diffHref = buildRunDiffFileHref(
                  pathname,
                  search,
                  file.path,
                );
                const detailHref = changeSummary.dirty
                  ? diffHref
                  : buildRunFileHref(pathname, search, file.path);
                const detailLabel = changeSummary.dirty
                  ? labels.viewDiff
                  : labels.viewSource;

                return (
                  <li
                    key={`${file.status}-${file.path}`}
                    className="rounded-[6px] border border-line bg-paper p-2"
                    data-testid="run-inspector-change-file"
                  >
                    <div className="mb-1 flex items-center gap-2">
                      <span
                        className={clsx(
                          "w-4 shrink-0 text-center font-mono text-[11px] font-bold",
                          changeStatusClass(file.status),
                        )}
                      >
                        {file.status}
                      </span>
                      <a
                        className="min-w-0 grow truncate text-[12px] font-semibold text-ink hover:underline"
                        href={diffHref}
                      >
                        {file.path}
                      </a>
                    </div>
                    <div className="flex items-center gap-2 pl-6 font-mono text-[10px] text-mute">
                      <span>+{file.additions}</span>
                      <span>-{file.deletions}</span>
                      {file.binary ? <span>{labels.binary}</span> : null}
                      <a
                        className="ml-auto text-ink-2 hover:underline"
                        href={detailHref}
                      >
                        {detailLabel}
                      </a>
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>

      <div hidden={activeTab !== "flow"} role="tabpanel">
        {flowSummary ? (
          <div className="rounded-[6px] border border-line bg-paper p-3">
            <h2 className="m-0 text-[13px] font-semibold text-ink">
              {flowSummary.title}
            </h2>
            {flowSummary.subtitle ? (
              <p className="mt-1 text-[12px] text-mute">
                {flowSummary.subtitle}
              </p>
            ) : null}
            <ol className="mt-3 flex list-none flex-col gap-1 p-0">
              {flowSummary.nodes.map((node) => (
                <li
                  key={node.id}
                  className="grid grid-cols-[1fr_auto] gap-2 rounded-[6px] bg-ivory px-2 py-1.5"
                  data-current={node.current ? "true" : "false"}
                  data-testid="run-inspector-flow-node"
                >
                  <span className="truncate text-[12px] text-ink">
                    {node.label}
                  </span>
                  <span className="font-mono text-[10px] text-mute">
                    {node.status}
                  </span>
                  {node.durationLabel || node.tokenLabel ? (
                    <span className="col-span-2 font-mono text-[10px] text-mute">
                      {[node.durationLabel, node.tokenLabel]
                        .filter(Boolean)
                        .join(" | ")}
                    </span>
                  ) : null}
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <p className="rounded-[6px] border border-line bg-paper p-3 text-[12px] text-mute">
            {labels.unavailable}
          </p>
        )}
        {flowExtras ? (
          <div className="mt-3 flex flex-col gap-3" data-testid="flow-extras">
            {flowExtras}
          </div>
        ) : null}
      </div>

      <div hidden={activeTab !== "actions"} role="tabpanel">
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {normalActions.map((action) => (
            <InspectorActionItem
              key={action.id}
              action={action}
              labels={labels}
            />
          ))}
        </ul>
        {dangerActions.length > 0 ? (
          <ul
            className="m-0 mt-2 flex list-none flex-col gap-2 border-t border-dashed border-line p-0 pt-2"
            data-testid="run-inspector-danger-actions"
          >
            {dangerActions.map((action) => (
              <InspectorActionItem
                key={action.id}
                danger
                action={action}
                labels={labels}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}
