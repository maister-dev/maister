import type { HitlDecisionControlsLabels } from "@/components/board/hitl/hitl-decision-labels";
import type { HookTripView } from "@/components/board/hitl/hitl-schema-views";
import type { ReactElement } from "react";

import { fillStringTemplate } from "@/components/board/hitl/hitl-schema-views";
import { Button } from "@/components/ui/button";

export function HookTripCard({
  hookTrip,
  disabled,
  labels,
  onOption,
}: {
  hookTrip: HookTripView;
  disabled: boolean;
  labels: HitlDecisionControlsLabels;
  onOption: (optionId: string) => void;
}): ReactElement {
  return (
    <div className="flex flex-col gap-3" data-testid="hook-trip-card">
      <p className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.06em] text-amber">
        {labels.hookTripTitle ?? "Guardrail trip"}
      </p>
      <p
        className="rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12.5px] leading-[1.5] text-ink-2"
        data-testid="hook-trip-summary"
      >
        {fillStringTemplate(
          labels.hookTripSummary ??
            '"$rule" guardrail tripped — resume the run or abort.',
          {
            $rule:
              labels[
                `hookTripRule.${hookTrip.rule}` as keyof HitlDecisionControlsLabels
              ] ?? hookTrip.rule,
          },
        )}
      </p>
      {hookTrip.diagnostics ? (
        <p
          className="font-mono text-[11px] text-mute"
          data-testid="hook-trip-diagnostics"
        >
          {fillStringTemplate(
            labels.hookTripDiagnostics ??
              "Completed without progress: $current/$threshold. Counted operations: $counted; progress resets: $resets; pending: $pending. Stop reason: $reason.",
            {
              $current: String(hookTrip.diagnostics.turnsSinceProgress),
              $threshold: String(hookTrip.diagnostics.threshold),
              $counted: String(hookTrip.diagnostics.countedOperations),
              $resets: String(hookTrip.diagnostics.progressResets),
              $pending: String(hookTrip.diagnostics.pendingOperations),
              $reason: hookTrip.diagnostics.stopReason,
            },
          )}
        </p>
      ) : null}
      {hookTrip.diagnostics ? (
        <details className="text-[11px] text-mute">
          <summary>
            {labels.hookTripDiagnosticDetails ?? "Diagnostic evidence"}
          </summary>
          <pre className="overflow-x-auto whitespace-pre-wrap">
            {JSON.stringify(hookTrip.diagnostics, null, 2)}
          </pre>
        </details>
      ) : null}
      {hookTrip.toolCallTitle ? (
        <p
          className="font-mono text-[11px] text-mute"
          data-testid="hook-trip-tool-call"
        >
          {fillStringTemplate(
            labels.hookTripToolCall ?? "Last tool: $title",
            { $title: hookTrip.toolCallTitle },
          )}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          data-testid="hook-trip-resume"
          disabled={disabled}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => onOption("resume")}
        >
          {labels.hookTripResume ?? "Resume"}
        </Button>
        <Button
          data-testid="hook-trip-abort"
          disabled={disabled}
          size="sm"
          type="button"
          variant="danger-soft"
          onClick={() => onOption("abort")}
        >
          {labels.hookTripAbort ?? "Abort"}
        </Button>
      </div>
    </div>
  );
}
