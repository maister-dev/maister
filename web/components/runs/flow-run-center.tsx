"use client";

import type { ReactElement, ReactNode } from "react";
import type {
  FlowRunNodeDto,
  FlowRunResultDto,
} from "@/lib/runs/flow-result-dto";
import type {
  FlowNodeArtifactResult,
  FlowNodeAttemptResult,
  FlowNodeGateResult,
  FlowNodeHitlResult,
  FlowNodeReadinessResult,
  FlowNodeResultDto,
  FlowNodeReviewResult,
} from "@/lib/runs/flow-node-result";

import { useEffect, useRef, useSyncExternalStore } from "react";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import clsx from "clsx";

import { useInertSiblings, useModalA11y } from "@/components/use-modal-a11y";
import { ContextLimitMessage } from "@/components/runs/context-limit-message";
import { NodeStatusIcon } from "@/components/runs/node-status-icon";
import { RunRecoverActions } from "@/components/runs/run-recover-actions";
import {
  NodeTranscriptPanel,
  type NodeTranscriptPanelLabels,
  transcriptPanelDefaultOpen,
} from "@/components/runs/node-transcript-panel";
import { buildFlowNodeResult } from "@/lib/runs/flow-node-result";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import {
  buildRunHref,
  parseRunQueryState,
  readRunPeekQuery,
  runChangesHref,
} from "@/lib/runs/run-query-state";
import {
  AttemptFailure,
  type AttemptFailureLabels,
} from "@/components/runs/attempt-failure";
import { OutputRepairSummary } from "@/components/runs/output-repair-summary";

export interface FlowRunCenterLabels {
  failure: AttemptFailureLabels;
  title: string;
  fullscreen: string;
  closeFullscreen: string;
  reviewChanges: string;
  nodes: string;
  selectedNode: string;
  currentNode: string;
  status: string;
  attempt: string;
  attempts: string;
  gates: string;
  artifacts: string;
  hitl: string;
  review: string;
  readiness: string;
  failed: string;
  reworked: string;
  openThreads: string;
  outdatedThreads: string;
  options: string;
  tokens: string;
  prompt: string;
  promptCopy: string;
  noGraph: string;
  noNode: string;
  // Localized node-status labels keyed by node_attempts.status (run.nodeStatus.*).
  nodeStatus: Record<string, string>;
  // Per-node agent transcript panel labels (run.transcript.*).
  transcript: NodeTranscriptPanelLabels;
}

export function selectFlowRunNode(
  result: FlowRunResultDto,
  requestedNodeId: string | null,
): FlowRunNodeDto | null {
  if (result.graph.kind !== "ready") return null;

  const byId = new Map(result.graph.nodes.map((node) => [node.id, node]));
  const requested =
    requestedNodeId !== null ? (byId.get(requestedNodeId) ?? null) : null;
  const current =
    result.graph.currentNodeId !== null
      ? (byId.get(result.graph.currentNodeId) ?? null)
      : null;
  const selected =
    result.graph.selectedNodeId !== null
      ? (byId.get(result.graph.selectedNodeId) ?? null)
      : null;

  return requested ?? current ?? selected ?? result.graph.nodes[0] ?? null;
}

function gateCount(node: FlowRunNodeDto): number {
  return node.gateSummary.total || node.declaredGateSummary.total;
}

function tokenTotal(result: FlowRunResultDto, node: FlowRunNodeDto): number {
  return result.timeline.entries
    .filter((entry) => entry.nodeId === node.id)
    .reduce((sum, entry) => sum + entry.tokens.total, 0);
}

function formatTokenCount(locale: string, value: number): string {
  return new Intl.NumberFormat(locale).format(value);
}

function hasNodeResultDetails(result: FlowNodeResultDto): boolean {
  return (
    result.flags.failed ||
    result.flags.reworked ||
    result.attempts.length > 0 ||
    result.gates.length > 0 ||
    result.artifacts.length > 0 ||
    result.hitl !== null ||
    result.review !== null ||
    result.readiness !== null
  );
}

function ResultSection({
  title,
  testId,
  children,
}: {
  title: string;
  testId: string;
  children: ReactNode;
}): ReactElement {
  return (
    <section
      className="min-w-0 max-w-full overflow-hidden rounded-[9px] border border-line bg-ivory p-3"
      data-testid={testId}
    >
      <h4 className="m-0 mb-2 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-mute">
        {title}
      </h4>
      {children}
    </section>
  );
}

function CompactRows({ children }: { children: ReactNode }): ReactElement {
  return <div className="grid min-w-0 max-w-full gap-1.5">{children}</div>;
}

function CompactRow({
  title,
  meta,
  tone,
}: {
  title: string;
  meta: string;
  tone?: "danger" | "default";
}): ReactElement {
  return (
    <div
      className={clsx(
        "grid min-w-0 max-w-full gap-1 rounded-[7px] border px-2.5 py-2 font-mono text-[11px] sm:grid-cols-[minmax(0,1fr)_minmax(0,14rem)]",
        tone === "danger"
          ? "border-red-200 bg-red-50 text-red-900"
          : "border-line bg-paper text-ink",
      )}
    >
      <span className="min-w-0 truncate font-semibold">{title}</span>
      <span className="min-w-0 truncate text-mute sm:text-right">{meta}</span>
    </div>
  );
}

function FlagBadges({
  result,
  labels,
}: {
  result: FlowNodeResultDto;
  labels: FlowRunCenterLabels;
}): ReactElement | null {
  if (!result.flags.failed && !result.flags.reworked) return null;

  return (
    <div className="flex flex-wrap gap-1.5" data-testid="flow-run-node-flags">
      {result.flags.failed ? (
        <span className="rounded-full border border-red-200 bg-red-50 px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-red-700">
          {labels.failed}
        </span>
      ) : null}
      {result.flags.reworked ? (
        <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-amber">
          {labels.reworked}
        </span>
      ) : null}
    </div>
  );
}

function AttemptPrompt({
  text,
  labels,
}: {
  text: string;
  labels: FlowRunCenterLabels;
}): ReactElement {
  return (
    <details
      className="group min-w-0 max-w-full overflow-hidden rounded-[7px] border border-line bg-paper"
      data-testid="flow-run-attempt-prompt"
    >
      <summary className="flex min-w-0 cursor-pointer select-none items-center gap-1 px-2.5 py-1.5 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-mute hover:text-ink">
        <span className="transition-transform group-open:rotate-90">›</span>
        <span className="min-w-0 truncate">{labels.prompt}</span>
      </summary>
      <div className="border-t border-line">
        <div className="flex justify-end px-2 pt-1.5">
          <button
            className="rounded border border-line bg-ivory px-1.5 py-px font-mono text-[10px] font-semibold text-mute hover:text-ink"
            type="button"
            onClick={() => void navigator.clipboard?.writeText(text)}
          >
            {labels.promptCopy}
          </button>
        </div>
        <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap break-words px-2.5 pb-2 pt-1 font-mono text-[11px] leading-[1.5] text-ink">
          {text}
        </pre>
      </div>
    </details>
  );
}

function AttemptRows({
  attempts,
  labels,
  locale,
}: {
  attempts: FlowNodeAttemptResult[];
  labels: FlowRunCenterLabels;
  locale: string;
}): ReactElement | null {
  if (attempts.length === 0) return null;

  return (
    <ResultSection testId="flow-run-node-attempts" title={labels.attempts}>
      <CompactRows>
        {attempts.map((attempt) => (
          <div
            key={`${attempt.attempt}:${attempt.startedAt}`}
            className="grid gap-1"
          >
            <CompactRow
              meta={`${attempt.status} | ${formatTokenCount(locale, attempt.tokenTotal)} ${labels.tokens}`}
              title={`${labels.attempt} ${attempt.attempt}`}
            />
            <AttemptFailure
              errorCode={attempt.errorCode}
              errorReason={attempt.errorReason}
              exitCode={attempt.exitCode}
              labels={labels.failure}
              status={attempt.status}
            />
            {attempt.outputRepair ? (
              <OutputRepairSummary
                outputRepair={attempt.outputRepair}
                sessionFallback={attempt.sessionFallback}
                sessionPolicy={attempt.sessionPolicy}
                workspacePolicy={attempt.workspacePolicy}
              />
            ) : null}
            {attempt.resolvedPrompt ? (
              <AttemptPrompt labels={labels} text={attempt.resolvedPrompt} />
            ) : null}
          </div>
        ))}
      </CompactRows>
    </ResultSection>
  );
}

function GateRows({
  gates,
  labels,
}: {
  gates: FlowNodeGateResult[];
  labels: FlowRunCenterLabels;
}): ReactElement | null {
  if (gates.length === 0) return null;

  return (
    <ResultSection testId="flow-run-node-gates" title={labels.gates}>
      <CompactRows>
        {gates.map((gate) => (
          <div key={`${gate.attempt}:${gate.gateId}:${gate.status}`}>
            <CompactRow
              meta={`${gate.kind} | ${gate.mode} | ${gate.status}`}
              title={gate.gateId}
              tone={gate.status === "failed" ? "danger" : "default"}
            />
            {gate.status === "failed" && gate.promptFailureReason ? (
              <p className="text-sm text-danger">
                <ContextLimitMessage reason={gate.promptFailureReason} />
              </p>
            ) : null}
          </div>
        ))}
      </CompactRows>
    </ResultSection>
  );
}

function ArtifactRows({
  artifacts,
  labels,
}: {
  artifacts: FlowNodeArtifactResult[];
  labels: FlowRunCenterLabels;
}): ReactElement | null {
  if (artifacts.length === 0) return null;

  return (
    <ResultSection testId="flow-run-node-artifacts" title={labels.artifacts}>
      <CompactRows>
        {artifacts.map((artifact) => (
          <CompactRow
            key={artifact.id}
            meta={[artifact.kind, artifact.state].filter(Boolean).join(" | ")}
            title={artifact.label}
          />
        ))}
      </CompactRows>
    </ResultSection>
  );
}

function HitlPanel({
  hitl,
  labels,
}: {
  hitl: FlowNodeHitlResult | null;
  labels: FlowRunCenterLabels;
}): ReactElement | null {
  if (hitl === null) return null;

  return (
    <ResultSection testId="flow-run-node-hitl" title={labels.hitl}>
      <CompactRow
        meta={`${hitl.optionCount} ${labels.options}`}
        title={[hitl.kind, hitl.criticality, hitl.assigneeLabel]
          .filter(Boolean)
          .join(" | ")}
      />
    </ResultSection>
  );
}

function ReviewPanel({
  review,
  labels,
}: {
  review: FlowNodeReviewResult | null;
  labels: FlowRunCenterLabels;
}): ReactElement | null {
  if (review === null) return null;

  return (
    <ResultSection testId="flow-run-node-review" title={labels.review}>
      <CompactRow
        meta={`${review.outdatedCount} ${labels.outdatedThreads}`}
        title={`${review.openCount} ${labels.openThreads}`}
      />
    </ResultSection>
  );
}

function ReadinessPanel({
  readiness,
  labels,
}: {
  readiness: FlowNodeReadinessResult | null;
  labels: FlowRunCenterLabels;
}): ReactElement | null {
  if (readiness === null) return null;

  return (
    <ResultSection testId="flow-run-node-readiness" title={labels.readiness}>
      <CompactRow
        meta={readiness.reasons.join(" | ")}
        title={readiness.state}
        tone={readiness.state === "failed" ? "danger" : "default"}
      />
    </ResultSection>
  );
}

function NodeResultDetails({
  result,
  labels,
  locale,
}: {
  result: FlowNodeResultDto;
  labels: FlowRunCenterLabels;
  locale: string;
}): ReactElement | null {
  if (!hasNodeResultDetails(result)) return null;

  return (
    <div
      className="mt-3 grid min-w-0 max-w-full gap-2"
      data-testid="flow-run-node-result"
    >
      <FlagBadges labels={labels} result={result} />
      <AttemptRows attempts={result.attempts} labels={labels} locale={locale} />
      <GateRows gates={result.gates} labels={labels} />
      <ArtifactRows artifacts={result.artifacts} labels={labels} />
      <HitlPanel hitl={result.hitl} labels={labels} />
      <ReviewPanel labels={labels} review={result.review} />
      <ReadinessPanel labels={labels} readiness={result.readiness} />
    </div>
  );
}

// Browser traversal can complete while the router is still refreshing the
// workbench. Apply it to the modal (including focus and inertness) immediately.
function onTraversal(notify: () => void): () => void {
  window.addEventListener("popstate", notify);

  return () => window.removeEventListener("popstate", notify);
}

function fullscreenRequested(): boolean {
  return (
    new URLSearchParams(window.location.search).get("flow") === "fullscreen"
  );
}

export function FlowRunCenter({
  result,
  labels,
  locale,
  graphView,
  checksLink,
  interruptControl,
  restartTarget,
  askViewer,
}: {
  result: FlowRunResultDto;
  labels: FlowRunCenterLabels;
  locale: string;
  graphView?: ReactNode;
  checksLink?: ReactNode;
  interruptControl?: ReactNode;
  askViewer?: { id: string; canAct: boolean };
  restartTarget?: {
    id: string;
    nodeId: string;
    checkpointAvailable: boolean;
  } | null;
}): ReactElement {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const query = searchParams.toString();
  const state = parseRunQueryState(searchParams);
  const selected = selectFlowRunNode(result, state.node);
  const selectedResult =
    selected !== null ? buildFlowNodeResult(result, selected) : null;

  const surface = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLAnchorElement>(null);
  const position = useRef<{ x: number; y: number } | null>(null);
  const fullscreen = useSyncExternalStore(
    onTraversal,
    fullscreenRequested,
    () => state.flow === "fullscreen",
  );
  const expanded = !!graphView && result.graph.kind === "ready" && fullscreen;
  const active = expanded && readRunPeekQuery(searchParams).selected === null;
  const close = (): void => {
    window.history.pushState(
      null,
      "",
      buildRunHref(pathname, window.location.search, { flow: null }) +
        window.location.hash,
    );
  };

  useModalA11y(surface, close, active);
  useInertSiblings(surface, active);
  useEffect(() => {
    if (!surface.current?.getClientRects().length) return;
    if (expanded) {
      position.current ??= { x: window.scrollX, y: window.scrollY };

      return;
    }
    const previous = position.current;

    if (previous) {
      opener.current?.focus({ preventScroll: true });
      window.scrollTo(previous.x, previous.y);
      position.current = null;
    }
  }, [expanded]);
  if (result.graph.kind !== "ready") {
    return (
      <section
        className="rounded-[14px] border border-dashed border-line bg-paper p-6 text-center font-mono text-[12px] text-mute"
        data-testid="flow-run-center-empty"
      >
        {labels.noGraph}
      </section>
    );
  }

  return (
    <section
      className="grid min-w-0 max-w-full gap-4"
      data-testid="flow-run-center"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <h2 className="m-0 font-sans text-[18px] font-bold tracking-[-0.01em] text-ink">
          {labels.title}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {checksLink}
          {graphView ? (
            <a
              ref={opener}
              className="rounded-full border border-line bg-ivory px-3 py-2 font-mono text-[11px] font-semibold text-ink hover:border-amber hover:text-amber"
              data-testid="flow-run-fullscreen"
              href={buildRunHref(pathname, query, { flow: "fullscreen" })}
              onClick={(event) => {
                if (
                  event.button ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                position.current = { x: window.scrollX, y: window.scrollY };
                window.history.pushState(
                  null,
                  "",
                  event.currentTarget.href + window.location.hash,
                );
              }}
            >
              {labels.fullscreen}
            </a>
          ) : null}
          {result.run.status === "Review" || result.review !== null ? (
            <Link
              className="rounded-full border border-line bg-ivory px-3 py-2 font-mono text-[11px] font-semibold text-ink hover:border-amber hover:text-amber"
              data-testid="flow-run-review-cta"
              href={runChangesHref(pathname, query)}
            >
              {labels.reviewChanges}
            </Link>
          ) : null}
        </div>
      </div>

      {graphView ? (
        <div className="h-[420px]">
          <div
            ref={surface}
            aria-label={expanded ? labels.title : undefined}
            aria-modal={active || undefined}
            className={clsx(
              "min-w-0 max-w-full overflow-hidden border border-line bg-paper",
              expanded
                ? "fixed inset-0 z-[80] flex flex-col [--flow-canvas-height:100%]"
                : "rounded-[10px]",
            )}
            data-testid="flow-run-graph-view"
            role={expanded ? "dialog" : undefined}
          >
            {expanded ? (
              <div className="flex shrink-0 items-center justify-between gap-3 px-3 py-2">
                <span className="font-semibold">{labels.title}</span>
                <button
                  className="rounded-md border border-line px-3 py-1.5 text-sm"
                  type="button"
                  onClick={close}
                >
                  {labels.closeFullscreen}
                </button>
              </div>
            ) : null}
            <div className={expanded ? "min-h-0 flex-1" : undefined}>
              {graphView}
            </div>
          </div>
        </div>
      ) : null}

      <div className="grid min-w-0 max-w-full gap-3 lg:grid-cols-[minmax(180px,240px)_minmax(0,1fr)]">
        <nav
          aria-label={labels.nodes}
          className="min-w-0 max-w-full overflow-hidden rounded-[10px] border border-line bg-paper p-2"
        >
          <div className="mb-2 px-1 font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-mute">
            {labels.nodes}
          </div>
          <ul className="m-0 flex min-w-0 list-none flex-col gap-1 p-0">
            {result.graph.nodes.map((node) => (
              <li key={node.id}>
                <Link
                  aria-current={selected?.id === node.id ? "step" : undefined}
                  className={clsx(
                    "flex w-full min-w-0 items-center justify-between gap-2 rounded-[7px] px-2 py-1.5 font-mono text-[11px]",
                    selected?.id === node.id
                      ? "bg-ivory text-ink"
                      : "text-ink-2 hover:bg-ivory",
                  )}
                  data-testid="flow-run-node-link"
                  href={buildRunHref(pathname, query, { node: node.id })}
                >
                  <span className="truncate">{node.displayLabel}</span>
                  <NodeStatusIcon
                    label={
                      labels.nodeStatus[node.runtimeStatus] ??
                      node.runtimeStatus
                    }
                    status={node.runtimeStatus}
                  />
                </Link>
              </li>
            ))}
          </ul>
        </nav>

        <div
          className="min-w-0 max-w-full overflow-hidden rounded-[10px] border border-line bg-paper p-4"
          data-testid="flow-run-selected-node"
        >
          {selected ? (
            <>
              <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-mute">
                    {labels.selectedNode}
                  </div>
                  <h3 className="m-0 mt-1 break-words font-sans text-[16px] font-bold tracking-[-0.01em] text-ink [overflow-wrap:anywhere]">
                    {selected.displayLabel}
                  </h3>
                </div>
                <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                  {selected.current ? (
                    <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-1 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-amber">
                      {labels.currentNode}
                    </span>
                  ) : null}
                  {selected.id === result.run.currentStepId
                    ? interruptControl
                    : null}
                </div>
                {restartTarget?.nodeId === selected.id ? (
                  <RunRecoverActions
                    canRecover
                    canDiscard={false}
                    checkpointAvailable={restartTarget.checkpointAvailable}
                    restartAttemptId={restartTarget.id}
                    runId={result.run.runId}
                  />
                ) : null}
              </div>

              <dl className="grid min-w-0 max-w-full gap-px overflow-hidden rounded-lg border border-line bg-line sm:grid-cols-4">
                {(
                  [
                    [
                      labels.status,
                      <span
                        key="status-value"
                        className="inline-flex items-center gap-1.5"
                      >
                        <NodeStatusIcon
                          label={
                            labels.nodeStatus[selected.runtimeStatus] ??
                            selected.runtimeStatus
                          }
                          status={selected.runtimeStatus}
                        />
                        <span>
                          {labels.nodeStatus[selected.runtimeStatus] ??
                            selected.runtimeStatus}
                        </span>
                      </span>,
                    ],
                    [labels.attempt, String(selected.attempt)],
                    [labels.gates, String(gateCount(selected))],
                    [
                      labels.tokens,
                      formatTokenCount(locale, tokenTotal(result, selected)),
                    ],
                  ] as Array<[string, ReactNode]>
                ).map(([label, value]) => (
                  <div key={label} className="min-w-0 bg-ivory px-3 py-2">
                    <dt className="font-mono text-[9.5px] font-bold uppercase tracking-[0.08em] text-mute">
                      {label}
                    </dt>
                    <dd className="m-0 mt-1 min-w-0 break-words font-mono text-[12px] font-semibold text-ink">
                      {value}
                    </dd>
                  </div>
                ))}
              </dl>

              <NodeTranscriptPanel
                canAnswerStructuredAsk={askViewer?.canAct}
                defaultOpen={transcriptPanelDefaultOpen(
                  Boolean(selected.current),
                  isLiveRunStatus(result.run.status),
                )}
                labels={labels.transcript}
                live={isLiveRunStatus(result.run.status)}
                nodeId={selected.id}
                readerId={askViewer?.id}
                runId={result.run.runId}
              />

              {selectedResult ? (
                <NodeResultDetails
                  labels={labels}
                  locale={locale}
                  result={selectedResult}
                />
              ) : null}
            </>
          ) : (
            <p className="m-0 text-center font-mono text-[12px] text-mute">
              {labels.noNode}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
