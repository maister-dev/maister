"use client";

/**
 * The BODY of a HITL request — actions, and the lazily-loaded run context behind
 * a disclosure the PARENT owns (ADR-174 `REQ-D16`/`REQ-D17`).
 *
 * Extracted from `HitlCard`, which was monolithic and therefore renderable only
 * as a card. The Desk needs this body inside a table row, where the row is the
 * header; `/inbox` is rebuilt on the same component, so the two surfaces render
 * ONE implementation rather than two that drift.
 *
 * `expanded` is a prop, not state: whoever owns the header owns the disclosure.
 * The fetch is this component's, because the loading and error branches belong
 * with the thing that loads.
 */

import type { HitlItem } from "@/lib/queries/hitl";
import type {
  InboxCardContext,
  InboxGateChip,
} from "@/lib/queries/inbox-context";
import type { ReactElement, ReactNode } from "react";

import {
  ArrowTopRightOnSquareIcon,
  CheckIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  MinusIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { buttonRecipe } from "@/components/ui/primitives";
import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import { AssignmentActions } from "@/components/board/assignment-actions";
import { RunHitlResponse } from "@/components/board/run-hitl-response";
import { FOCUSABLE } from "@/components/use-modal-a11y";
import { runReviewHref } from "@/lib/runs/run-query-state";

type GateTone = "ok" | "warn" | "bad" | "muted";

const GATE_TONE: Record<string, GateTone> = {
  passed: "ok",
  failed: "bad",
  stale: "warn",
  pending: "warn",
  running: "warn",
  skipped: "muted",
  overridden: "muted",
};

const GATE_CHIP_TONE: Record<GateTone, StatusChipTone> = {
  ok: "info",
  warn: "attention",
  bad: "danger",
  muted: "muted",
};

function GateIcon({ tone }: { tone: GateTone }): ReactElement {
  const cls = "h-3 w-3";

  if (tone === "ok") return <CheckIcon aria-hidden="true" className={cls} />;
  if (tone === "bad") return <XMarkIcon aria-hidden="true" className={cls} />;
  if (tone === "warn") return <ClockIcon aria-hidden="true" className={cls} />;

  return <MinusIcon aria-hidden="true" className={cls} />;
}

const MAX_GATE_CHIPS = 5;

export function staleCount(summary: Record<string, unknown> | null): number {
  if (summary === null) return 0;
  const count = summary.count;

  return typeof count === "number" && count > 0 ? count : 0;
}

export function isReviewGate(item: HitlItem): boolean {
  return (
    item.kind === "human" &&
    typeof item.schema === "object" &&
    item.schema !== null &&
    !Array.isArray(item.schema) &&
    (item.schema as { review?: unknown }).review === true
  );
}

export interface HitlPanelProps {
  item: HitlItem;
  canAct: boolean;
  // Server-derived `readRepoFiles` on the item's project (the consensus draft
  // download serves agent output that can quote repository files).
  canReadRepoFiles?: boolean;
  currentUserId: string;
  /** Owned by the parent — the card's header button, or the Desk's table row. */
  expanded: boolean;
  /**
   * Lets the panel ASK to be expanded without owning the state. The "Respond"
   * affordance needs the context region open to be useful, and the parent is
   * the only thing that can open it.
   */
  onRequestExpand?: () => void;
}

export function HitlPanel({
  item,
  canAct,
  canReadRepoFiles = false,
  currentUserId,
  expanded,
  onRequestExpand,
}: HitlPanelProps): ReactElement {
  const t = useTranslations("inbox");
  const tb = useTranslations("board");
  const router = useRouter();
  const [context, setContext] = useState<InboxCardContext | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  // Gates the AUTO-load, not the render: one request per panel, ever. Retry is
  // the reader's explicit decision below.
  const requestedRunIdRef = useRef<string | null>(null);
  const contextAbortRef = useRef<AbortController | null>(null);

  const fetchContext = useCallback((): Promise<void> => {
    contextAbortRef.current?.abort();
    const controller = new AbortController();

    contextAbortRef.current = controller;
    setLoading(true);
    setError(false);

    return fetch(`/api/runs/${encodeURIComponent(item.runId)}/inbox-context`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error("inbox-context");
        const data = (await res.json()) as InboxCardContext;

        if (!controller.signal.aborted) {
          setContext(data);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setError(true);
        }
      })
      .finally(() => {
        if (contextAbortRef.current === controller) {
          contextAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });
  }, [item.runId]);

  // `REQ-D16`: on FIRST EXPAND, never on mount. The Desk may hold many
  // `WaitingOnHuman` rows, and a mount-time fetch would fire one request per row
  // on page load — invisible in review, obvious in production.
  useEffect(() => {
    if (!expanded) return;
    if (requestedRunIdRef.current === item.runId) return;
    requestedRunIdRef.current = item.runId;
    void fetchContext();
  }, [expanded, item.runId, fetchContext]);

  useEffect(
    () => () => {
      // An aborted read didn't finish the first expansion (Strict Mode replays effects).
      if (contextAbortRef.current) requestedRunIdRef.current = null;
      contextAbortRef.current?.abort();
      contextAbortRef.current = null;
    },
    [item.runId],
  );

  const loadContext = (): Promise<void> => fetchContext();

  // "Respond" must lead to the answer controls. On an open panel (a Desk row
  // is always open) they are already rendered below the action row; on a
  // closed one they exist only after the parent has opened it.
  const responseRef = useRef<HTMLDivElement | null>(null);
  const revealResponseOnOpen = useRef(false);

  useEffect(() => {
    if (!expanded || !revealResponseOnOpen.current) return;
    revealResponseOnOpen.current = false;
    revealHitlResponse(responseRef.current);
  }, [expanded]);

  const respond = (): void => {
    if (expanded) {
      revealHitlResponse(responseRef.current);

      return;
    }
    if (!onRequestExpand) return;
    revealResponseOnOpen.current = true;
    onRequestExpand();
  };

  const stale = staleCount(item.assignmentStaleEvidenceSummary);
  const isPermission = item.kind === "permission";
  const isAgentQuestion = item.kind === "agent_question";
  const isReview = isReviewGate(item);
  const budgetClaimCanBeReplaced =
    item.kind === "budget_breach" && item.claimStage === "failed";
  const isRecoverableCheckpoint =
    item.assignedContinuation?.recoverableCheckpoint === true;
  const reviewHref = runReviewHref(item.runId);
  const response = (
    <RunHitlResponse
      compact
      additionalNote={item.additionalNote}
      answerAttribution={item.answerAttribution}
      answerState={item.answerState}
      assignedContinuation={item.assignedContinuation}
      availableOptions={item.availableOptions}
      canAct={canAct}
      canReadRepoFiles={canReadRepoFiles}
      canRetryDelivery={item.canRetryDelivery}
      displayedAskResponse={item.displayedAskResponse}
      lookupLabels={item.lookupLabels}
      claimStage={item.claimStage}
      criticality={item.criticality}
      currentUserId={currentUserId}
      hitlRequestId={item.hitlRequestId}
      kind={item.kind}
      options={item.options}
      prompt={item.prompt}
      runId={item.runId}
      declarationFingerprint={item.declarationFingerprint}
      schema={item.schema}
      storedResponse={item.storedResponse}
      surface={item.runKind === "scratch" ? "scratch" : "flow"}
      // `router.refresh()`, not `window.location.reload()`: this panel now
      // renders inside a Desk row whose expansion is client state, and a
      // full reload would collapse every open row on the page. The RSC
      // refetch shows the same answered state — it is what the non-
      // permission arm below has always used.
      onRespond={() => router.refresh()}
    />
  );

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-4 pb-3.5 pt-2.5">
        {isReview && item.answerState === "open" ? (
          <a
            className={buttonRecipe({ variant: "primary", size: "sm" })}
            href={reviewHref}
          >
            {t("reviewCode")}
            <ArrowTopRightOnSquareIcon
              aria-hidden="true"
              className="h-3.5 w-3.5"
            />
          </a>
        ) : (isPermission && canAct) ||
          (!isRecoverableCheckpoint &&
            item.answerState === "answer_stored" &&
            !budgetClaimCanBeReplaced) ? (
          response
        ) : canAct && !isRecoverableCheckpoint ? (
          <Button size="sm" type="button" variant="secondary" onClick={respond}>
            {isAgentQuestion ? t("answerClarification") : t("respond")}
          </Button>
        ) : null}

        <AssignmentActions
          assigneeUserId={item.assigneeUserId}
          assignmentId={item.assignmentId}
          canAct={canAct}
          currentUserId={currentUserId}
          labels={{
            claim: tb("assignmentClaim"),
            release: tb("assignmentRelease"),
            takeOver: tb("assignmentTakeOver"),
          }}
          status={item.assignmentStatus}
        />

        {!isRecoverableCheckpoint ? (
          <a
            className="ml-auto inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-accent-2 hover:underline"
            href={
              isReview
                ? reviewHref
                : item.runKind === "scratch"
                  ? `/scratch-runs/${item.runId}`
                  : `/runs/${item.runId}`
            }
          >
            {t("viewRun")}
            <ArrowTopRightOnSquareIcon
              aria-hidden="true"
              className="h-3.5 w-3.5"
            />
          </a>
        ) : null}
      </div>
      {isRecoverableCheckpoint ? (
        <div className="px-4 pb-3.5">{response}</div>
      ) : null}

      {expanded ? (
        <div
          className="border-t border-line bg-[color-mix(in_oklab,var(--ivory)_50%,var(--paper))] px-4 py-3.5"
          data-testid="hitl-panel-context"
        >
          {loading ? (
            <div className="font-mono text-[11px] text-mute" role="status">
              {t("contextLoading")}
            </div>
          ) : error ? (
            <div
              className="flex items-center gap-3 font-mono text-[11px] text-danger"
              role="alert"
            >
              {t("contextError")}
              <Button
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void loadContext()}
              >
                {t("retry")}
              </Button>
            </div>
          ) : context ? (
            <ExpandedContext context={context} stale={stale} t={t} />
          ) : null}

          {!isReview &&
          !isPermission &&
          !isRecoverableCheckpoint &&
          (item.answerState !== "answer_stored" || budgetClaimCanBeReplaced) &&
          canAct ? (
            <div
              ref={responseRef}
              className="mt-3.5 border-t border-line pt-3.5"
              data-testid="hitl-panel-response"
            >
              <RunHitlResponse
                compact
                additionalNote={item.additionalNote}
                answerAttribution={item.answerAttribution}
                answerState={item.answerState}
                assignedContinuation={item.assignedContinuation}
                availableOptions={
                  item.kind === "budget_breach"
                    ? (context?.availableOptions ?? item.availableOptions)
                    : item.availableOptions
                }
                budgetProgress={context?.budgetProgress ?? null}
                canAct={canAct}
                canReadRepoFiles={canReadRepoFiles}
                canRetryDelivery={item.canRetryDelivery}
                displayedAskResponse={item.displayedAskResponse}
                lookupLabels={item.lookupLabels}
                claimStage={context?.claimStage ?? item.claimStage}
                criticality={item.criticality}
                currentUserId={currentUserId}
                hitlRequestId={item.hitlRequestId}
                kind={item.kind}
                nodeInterrupt={item.nodeInterrupt}
                options={item.options}
                prompt={item.prompt}
                runId={item.runId}
                declarationFingerprint={item.declarationFingerprint}
                schema={item.schema}
                storedResponse={item.storedResponse}
                surface={item.runKind === "scratch" ? "scratch" : "flow"}
                onRespond={() => router.refresh()}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/**
 * Scrolls the answer controls into view and focuses where answering starts:
 * the selected choice of a radio group (its keyboard entry point), otherwise
 * the first control.
 */
export function revealHitlResponse(region: HTMLElement | null): void {
  if (!region) return;
  if (typeof region.scrollIntoView === "function") {
    region.scrollIntoView({ block: "nearest" });
  }
  const target =
    region.querySelector<HTMLElement>(
      'input[type="radio"]:checked:not([disabled])',
    ) ?? region.querySelector<HTMLElement>(FOCUSABLE);

  target?.focus({ preventScroll: true });
}

function Section({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="mb-3 last:mb-0">
      <div className="mb-1.5 font-mono text-[10px] uppercase tracking-[0.12em] text-mute">
        {label}
      </div>
      {children}
    </div>
  );
}

function ExpandedContext({
  context,
  stale,
  t,
}: {
  context: InboxCardContext;
  stale: number;
  t: ReturnType<typeof useTranslations>;
}): ReactElement {
  // Blocking gates first, then advisory; cap the chips and roll the rest into
  // a "+k more" chip.
  const ordered = [...context.gates].sort(
    (a, b) => Number(b.mode === "blocking") - Number(a.mode === "blocking"),
  );
  const shown = ordered.slice(0, MAX_GATE_CHIPS);
  const overflow = ordered.length - shown.length;

  return (
    <>
      {context.gates.length > 0 || stale > 0 ? (
        <Section label={t("gatesEvidence")}>
          <div className="flex flex-wrap gap-1.5">
            {shown.map((gate: InboxGateChip) => {
              const tone = GATE_TONE[gate.status] ?? "muted";

              return (
                <StatusChip
                  key={gate.gateId}
                  casing="normal"
                  className="px-1.5 text-[10.5px] tracking-[0.02em]"
                  shape="tag"
                  tone={GATE_CHIP_TONE[tone]}
                >
                  <GateIcon tone={tone} />
                  {gate.gateId}
                </StatusChip>
              );
            })}
            {overflow > 0 ? (
              <StatusChip
                casing="normal"
                className="px-1.5 text-[10.5px] tracking-[0.02em]"
                shape="tag"
                tone="muted"
              >
                {t("moreGates", { count: overflow })}
              </StatusChip>
            ) : null}
            {stale > 0 ? (
              <StatusChip
                casing="normal"
                className="px-1.5 text-[10.5px] tracking-[0.02em]"
                shape="tag"
                tone="muted"
              >
                <ExclamationTriangleIcon
                  aria-hidden="true"
                  className="h-3 w-3"
                />
                {t("staleEvidence", { count: stale })}
              </StatusChip>
            ) : null}
          </div>
        </Section>
      ) : null}

      {context.lastAgentMessage ? (
        <Section label={t("lastAgentMessage")}>
          <div className="max-h-32 overflow-y-auto whitespace-pre-wrap rounded-md border border-line bg-paper px-3 py-2 text-[12.5px] leading-[1.5] text-ink-2">
            {context.lastAgentMessage.text}
          </div>
        </Section>
      ) : null}

      {context.progress ? (
        <Section label={t("stageProgress")}>
          <div className="flex items-center gap-2">
            <div className="h-1.5 w-32 overflow-hidden rounded-full bg-line">
              <div
                className="h-full bg-accent-2"
                style={{
                  width: `${Math.round(
                    (context.progress.done / context.progress.total) * 100,
                  )}%`,
                }}
              />
            </div>
            <span className="font-mono text-[11px] text-ink-2">
              {context.progress.done} / {context.progress.total}
            </span>
          </div>
        </Section>
      ) : null}

      {context.diff ? (
        <Section label={t("changes")}>
          <span className="font-mono text-[11.5px] text-ink-2">
            {t("changesSummary", {
              files: context.diff.files,
              additions: context.diff.additions,
              deletions: context.diff.deletions,
            })}
          </span>
        </Section>
      ) : null}
    </>
  );
}
