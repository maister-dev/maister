import type {
  ConsensusTechnicalCode,
  HitlDecisionControlsLabels,
} from "@/components/board/hitl/hitl-decision-labels";
import type { ConsensusHitlView } from "@/components/board/hitl/hitl-schema-views";
import type {
  ConsensusEscalationReason,
  ConsensusPartialCause,
  ConsensusResolutionDraft,
  ConsensusResolutionTechnicalFailure,
  ConsensusTextBoundsView,
} from "@/lib/flows/consensus-resolution";
import type { ReactElement } from "react";

import {
  ArrowDownTrayIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";

import { isAcpContextFailureReason } from "../../../../runtime/acp-context-failure";

import { CONSENSUS_TECHNICAL_CODES } from "@/components/board/hitl/hitl-decision-labels";
import { labeledNumber } from "@/components/board/hitl/hitl-schema-views";
import { ContextLimitMessage } from "@/components/runs/context-limit-message";
import { Button } from "@/components/ui/button";
import { TextareaField } from "@/components/ui/text-field";
import {
  consensusPartialCause,
  isConsensusDraftPickable,
} from "@/lib/flows/consensus-resolution";

const PARTIAL_CAUSE_FALLBACK: Record<ConsensusPartialCause, string> = {
  output_cap_exceeded: "output size limit reached",
  max_tokens: "token limit reached",
  max_turn_requests: "turn limit reached",
  refusal: "the agent refused",
  cancelled: "cancelled",
  host_failure: "runner failure",
  unknown: "unknown stop reason",
};

const TECHNICAL_CODE_FALLBACK: Record<ConsensusTechnicalCode, string> = {
  invalid_json: "returned malformed JSON",
  invalid_schema: "returned a verdict in the wrong shape",
  missing_axes: "skipped required axes",
  unknown_axes: "judged undeclared axes",
  empty_disagreement: "disagreed without giving a reason",
  output_cap_exceeded: "output exceeded the size limit",
  target_missing: "the draft to verify was missing",
  EXECUTOR_UNAVAILABLE: "the runner was unavailable",
  ACP_PROTOCOL: "agent protocol error",
  CRASH: "the verifier crashed",
  other: "verification failed",
};

const ESCALATION_FALLBACK: Record<ConsensusEscalationReason, string> = {
  technical_only:
    "Verifiers could not judge the drafts — run another round or resolve manually.",
  rounds_exhausted:
    "No agreement after the last allowed round — pick a draft, resolve, or abort.",
  single_pass:
    "No agreement in the single allowed round — pick a draft, resolve, or abort.",
};

function technicalCode(errorCode: string): ConsensusTechnicalCode {
  return (CONSENSUS_TECHNICAL_CODES as readonly string[]).includes(errorCode)
    ? (errorCode as ConsensusTechnicalCode)
    : "other";
}

// One pass, so a verifier id that happens to contain `$n` is never rewritten.
function fillConsensusTemplate(
  template: string,
  tokens: Record<"verifier" | "target" | "n", string>,
): string {
  return template.replace(
    /\$(verifier|target|n)\b/g,
    (_match, token: "verifier" | "target" | "n") => tokens[token],
  );
}

// The D1 truncation marker is an engine protocol string (English, byte counts);
// the card replaces it with a localized chip when the record says it was cut.
const CONSENSUS_TRUNCATION_MARKER =
  /\n\[consensus text truncated: dropped \d+ UTF-8 bytes; cap \d+ bytes\]$/;

function displayExcerpt(
  text: string | undefined,
  bounds: ConsensusTextBoundsView | undefined,
): string | undefined {
  if (!text) return undefined;

  return bounds ? text.replace(CONSENSUS_TRUNCATION_MARKER, "") : text;
}

function omittedKilobytes(bounds: ConsensusTextBoundsView): number {
  return Math.max(1, Math.ceil(bounds.droppedBytes / 1024));
}

function ConsensusExcerpt({
  text,
  bounds,
  ariaLabel,
  omittedTemplate,
  testId,
  className,
}: {
  text: string;
  bounds?: ConsensusTextBoundsView;
  ariaLabel: string;
  omittedTemplate: string;
  testId: string;
  className: string;
}): ReactElement {
  return (
    <>
      {bounds ? (
        <span
          className="mt-2 inline-flex w-fit rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-mute"
          data-testid={`${testId}-omitted`}
        >
          {omittedTemplate.replace("$kb", String(omittedKilobytes(bounds)))}
        </span>
      ) : null}
      <p
        aria-label={ariaLabel}
        className={className}
        data-testid={testId}
        role="region"
        // A capped-height excerpt scrolls; a keyboard user can only read the
        // overflow if the region takes focus (axe scrollable-region-focusable).
        // eslint-disable-next-line jsx-a11y-x/no-noninteractive-tabindex
        tabIndex={0}
      >
        {text}
      </p>
    </>
  );
}

function ConsensusDownloadLink({
  href,
  label,
  ariaLabel,
  testId,
}: {
  href: string;
  label: string;
  ariaLabel: string;
  testId: string;
}): ReactElement {
  return (
    <a
      download
      aria-label={ariaLabel}
      className="mt-2 inline-flex w-fit items-center gap-1 font-mono text-[11px] text-amber underline"
      data-testid={testId}
      href={href}
    >
      <ArrowDownTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
      {label}
    </a>
  );
}

function payloadHref(runId: string, artifactId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/payload`;
}

function ConsensusDraftCard({
  draft,
  labels,
  disabled,
  pickAllowed,
  canReadRepoFiles,
  onDecision,
}: {
  draft: ConsensusResolutionDraft;
  labels: HitlDecisionControlsLabels;
  disabled: boolean;
  pickAllowed: boolean;
  canReadRepoFiles: boolean;
  onDecision: (decision: string) => void;
}): ReactElement {
  const pickable = isConsensusDraftPickable(draft);
  const partial = draft.classification === "partial";
  const cause = consensusPartialCause(draft);
  const reasonId = `consensus-unavailable-reason-${draft.slot}`;
  const excerpt = displayExcerpt(draft.excerpt, draft.excerptBounds);

  return (
    <article
      className="flex flex-col rounded-[8px] border border-line bg-paper px-3 py-2"
      data-testid={`consensus-draft-${draft.slot}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <b className="min-w-0 break-words text-[12.5px] font-semibold text-ink">
          {draft.label ||
            labeledNumber(
              labels.consensusDraftFallback ?? "Draft $n",
              draft.slot,
            )}
        </b>
        {partial ? (
          <span
            className="rounded-full border border-amber-line bg-amber-soft px-2 py-0.5 font-mono text-[10px] text-amber"
            data-testid={`consensus-partial-draft-${draft.slot}`}
          >
            {labels.consensusPartial ?? "Partial"} ·{" "}
            {labels[`consensusPartialCause.${cause}`] ??
              PARTIAL_CAUSE_FALLBACK[cause]}
          </span>
        ) : null}
        {pickable ? null : (
          <span
            className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-mute"
            data-testid={`consensus-unavailable-draft-${draft.slot}`}
          >
            {labels.consensusUnavailable ?? "Unavailable"}
          </span>
        )}
        {pickAllowed ? (
          <Button
            aria-describedby={pickable ? undefined : reasonId}
            aria-disabled={pickable ? undefined : true}
            data-testid={`consensus-pick-draft-${draft.slot}`}
            disabled={disabled || !pickable}
            size="sm"
            type="button"
            variant={pickable && !partial ? "primary" : "secondary"}
            onClick={() => onDecision(draft.decision)}
          >
            {labeledNumber(
              labels.consensusPickDraft ?? "Use draft $n",
              draft.slot,
            )}
          </Button>
        ) : null}
      </div>
      {isAcpContextFailureReason(draft.reason) ? (
        <p className="mt-1 text-sm text-danger">
          <ContextLimitMessage reason={draft.reason} />
        </p>
      ) : null}
      {pickable ? null : (
        <p className="mt-1 text-[12px] text-mute" id={reasonId}>
          {labels.consensusUnavailableReason ?? "No draft text was produced."}
        </p>
      )}
      {excerpt ? (
        <ConsensusExcerpt
          ariaLabel={labeledNumber(
            labels.consensusDraftExcerptAria ?? "Draft $n excerpt",
            draft.slot,
          )}
          bounds={draft.excerptBounds}
          className="mt-2 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-[12px] leading-[1.5] text-ink-2"
          omittedTemplate={
            labels.consensusExcerptOmitted ?? "Excerpt — $kb KB omitted"
          }
          testId={`consensus-draft-excerpt-${draft.slot}`}
          text={excerpt}
        />
      ) : null}
      {draft.artifactRef && draft.artifactRunId && canReadRepoFiles ? (
        <ConsensusDownloadLink
          ariaLabel={labeledNumber(
            labels.consensusDownloadDraftAria ?? "Download full draft $n",
            draft.slot,
          )}
          href={payloadHref(draft.artifactRunId, draft.artifactRef)}
          label={labels.consensusDownloadDraft ?? "Download full draft"}
          testId={`consensus-draft-artifact-${draft.slot}`}
        />
      ) : null}
    </article>
  );
}

function ConsensusTechnicalFailureRow({
  failure,
  labels,
}: {
  failure: ConsensusResolutionTechnicalFailure;
  labels: HitlDecisionControlsLabels;
}): ReactElement {
  const code = technicalCode(failure.errorCode);
  const subject = fillConsensusTemplate(
    failure.targetSlot
      ? (labels.consensusTechnicalFailureRow ?? "Verifier $verifier · Draft $n")
      : (labels.consensusTechnicalFailureTarget ??
          "Verifier $verifier · $target"),
    {
      verifier: failure.verifierId,
      target: failure.targetParticipantId,
      n: String(failure.targetSlot ?? ""),
    },
  );

  return (
    <li className="rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-ink-2">
      <span className="font-semibold text-ink">{subject}</span>
      {": "}
      {failure.errorReason ? (
        <ContextLimitMessage reason={failure.errorReason} />
      ) : (
        (labels[`consensusTechnicalCode.${code}`] ??
        TECHNICAL_CODE_FALLBACK[code])
      )}
      <span className="ml-1.5 font-mono text-[10.5px] text-mute">
        ({labels.consensusTechnicalDiagnostic ?? "Code"}: {failure.errorCode})
      </span>
    </li>
  );
}

export function ConsensusHitlCard({
  view,
  labels,
  comments,
  disabled,
  compact,
  canReadRepoFiles,
  onCommentsChange,
  onDecision,
}: {
  view: ConsensusHitlView;
  labels: HitlDecisionControlsLabels;
  comments: string;
  disabled: boolean;
  compact?: boolean;
  canReadRepoFiles: boolean;
  onCommentsChange: (v: string) => void;
  onDecision: (decision: string) => void;
}): ReactElement {
  const hasDecision = (decision: string): boolean =>
    view.allowedDecisions.includes(decision);
  const canProvideResolution = hasDecision("provide-resolution");
  const canRerunRound = hasDecision("re-run-round");
  const canAbort = hasDecision("abort");
  const resolutionBlank = comments.trim().length === 0;
  const technicalOnly =
    view.technicalFailures.length > 0 && view.disagreements.length === 0;
  const debate = view.debateLog;
  const debateExcerpt = displayExcerpt(debate?.excerpt, debate?.excerptBounds);

  return (
    <div
      className={clsx("flex flex-col", compact ? "gap-2.5" : "gap-3")}
      data-testid="consensus-hitl-card"
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-amber">
          {labels.consensusTitle ?? "Consensus resolution"}
        </p>
        <span
          className="rounded-full border border-line bg-ivory px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.04em] text-ink-2"
          data-testid="consensus-round"
        >
          {labeledNumber(labels.consensusRound ?? "Round $n", view.round)}
        </span>
      </div>

      {view.escalationReason ? (
        <p
          className={clsx(
            "flex items-start gap-1.5 text-[12.5px] leading-[1.5]",
            view.escalationReason === "technical_only"
              ? "text-amber"
              : "text-ink-2",
          )}
          data-testid="consensus-escalation"
        >
          {view.escalationReason === "technical_only" ? (
            <ExclamationTriangleIcon
              aria-hidden="true"
              className="mt-0.5 h-4 w-4 flex-none"
            />
          ) : null}
          {labels[`consensusEscalation.${view.escalationReason}`] ??
            ESCALATION_FALLBACK[view.escalationReason]}
        </p>
      ) : null}

      {view.drafts.length > 0 ? (
        <div className="grid gap-2" data-testid="consensus-drafts">
          <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
            {labels.consensusDrafts ?? "Drafts"}
          </p>
          {view.drafts.map((draft) => (
            <ConsensusDraftCard
              key={`${draft.decision}-${draft.slot}`}
              canReadRepoFiles={canReadRepoFiles}
              disabled={disabled}
              draft={draft}
              labels={labels}
              pickAllowed={hasDecision(draft.decision)}
              onDecision={onDecision}
            />
          ))}
        </div>
      ) : null}

      {technicalOnly ? null : (
        <div className="grid gap-1.5" data-testid="consensus-disagreements">
          <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
            {labels.consensusDisagreements ?? "Disagreements"}
          </p>
          {view.disagreements.length > 0 ? (
            <ul className="grid gap-1.5">
              {view.disagreements.map((item, index) => (
                <li
                  key={`${item.axis}-${index}`}
                  className="rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2"
                >
                  <span className="font-mono text-[11px] font-bold uppercase tracking-[0.04em] text-amber">
                    {item.axis}
                  </span>
                  {item.summary ? (
                    <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-[1.5] text-ink-2">
                      {item.summary}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="rounded-[8px] border border-line bg-ivory px-3 py-2 text-[12px] text-mute">
              {labels.consensusNoDisagreements ?? "No material disagreements"}
            </p>
          )}
        </div>
      )}

      {view.technicalFailures.length > 0 ? (
        <div
          className="grid gap-1.5"
          data-testid="consensus-technical-failures"
        >
          <p className="flex items-center gap-1.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-amber">
            <ExclamationTriangleIcon
              aria-hidden="true"
              className="h-3.5 w-3.5"
            />
            {labels.consensusTechnicalFailures ??
              "Technical verification failures"}
          </p>
          <ul className="grid gap-1.5">
            {view.technicalFailures.map((failure, index) => (
              <ConsensusTechnicalFailureRow
                key={`${failure.verifierId}-${failure.targetParticipantId}-${index}`}
                failure={failure}
                labels={labels}
              />
            ))}
          </ul>
        </div>
      ) : null}

      {debateExcerpt || (debate?.artifactRef && debate.artifactRunId) ? (
        <div className="grid gap-1.5" data-testid="consensus-debate-log">
          <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-mute">
            {labels.consensusDebateLog ?? "Debate log"}
          </p>
          {debateExcerpt ? (
            <ConsensusExcerpt
              ariaLabel={
                labels.consensusDebateExcerptAria ?? "Debate log excerpt"
              }
              bounds={debate?.excerptBounds}
              className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-[8px] border border-line bg-ivory px-3 py-2 text-[12px] leading-[1.5] text-ink-2"
              omittedTemplate={
                labels.consensusExcerptOmitted ?? "Excerpt — $kb KB omitted"
              }
              testId="consensus-debate-excerpt"
              text={debateExcerpt}
            />
          ) : null}
          {debate?.artifactRef && debate.artifactRunId ? (
            <ConsensusDownloadLink
              ariaLabel={
                labels.consensusDownloadDebate ?? "Download full debate"
              }
              href={payloadHref(debate.artifactRunId, debate.artifactRef)}
              label={labels.consensusDownloadDebate ?? "Download full debate"}
              testId="consensus-debate-artifact"
            />
          ) : null}
        </div>
      ) : null}

      {canProvideResolution ? (
        <div className="grid gap-1.5">
          <TextareaField
            disabled={disabled}
            id="hitl-consensus-resolution"
            inputClassName={compact ? "min-h-[72px]" : "min-h-[110px]"}
            label={labels.consensusResolutionLabel ?? "Human resolution"}
            placeholder={
              labels.consensusResolutionPlaceholder ??
              "Write the trusted resolution for synthesis."
            }
            testId="consensus-resolution-input"
            value={comments}
            onChange={onCommentsChange}
          />
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {canProvideResolution ? (
          <Button
            data-testid="consensus-provide-resolution"
            disabled={disabled || resolutionBlank}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => onDecision("provide-resolution")}
          >
            {labels.consensusProvideResolution ?? "Use resolution"}
          </Button>
        ) : null}
        {canRerunRound ? (
          <Button
            data-testid="consensus-rerun-round"
            disabled={disabled}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onDecision("re-run-round")}
          >
            {labels.consensusRerunRound ?? "Run another round"}
          </Button>
        ) : null}
        {canAbort ? (
          <Button
            data-testid="consensus-abort"
            disabled={disabled}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={() => onDecision("abort")}
          >
            {labels.consensusAbort ?? "Abort"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
