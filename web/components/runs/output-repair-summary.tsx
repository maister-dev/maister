"use client";

import type { ReactElement } from "react";
import type {
  NodeAttemptOutputRepairPublic,
  OutputDeficiencyCode,
  OutputRepairDeficiencyRecord,
  OutputRepairDispatchMode,
} from "@/lib/flows/graph/output-repair";

import { useTranslations } from "next-intl";

const KNOWN_DEFICIENCY_CODES = new Set<OutputDeficiencyCode>([
  "structured_missing",
  "structured_malformed",
  "structured_too_large",
  "structured_field_missing",
  "structured_schema_violation",
  "routing_value_invalid",
  "plan_review_missing",
  "plan_review_invalid",
  "file_missing",
  "file_empty",
  "file_stale_unchanged",
  "file_disappeared",
  "file_missing_sections",
  "file_invalid_encoding",
  "file_too_large",
  "changes_missing",
  "schema_unresolvable",
  "manifest_config_invalid",
  "file_symlink_or_escape",
  "file_hardlink_anomaly",
  "file_not_regular",
  "file_changed_during_read",
  "workspace_root_unverified",
  "file_unreadable",
  "evidence_storage_unavailable",
  "workspace_fenced",
  "context_exhausted",
  "max_output_tokens",
  "quality_gate_failed",
]);

const KNOWN_ROUND_OUTCOMES = new Set([
  "repaired",
  "still_deficient",
  "non_recoverable",
  "session_unavailable",
  "cancelled",
  "failed",
]);

const KNOWN_DISPOSITIONS = new Set([
  "repaired",
  "exhausted",
  "failed",
  "session_unavailable",
  "source_session_exited",
  "session_not_resumable",
  "adapter_resume_unsupported",
  "runner_mismatch",
  "session_handle_unavailable",
  "session_not_found_pre_accept",
  "checkpoint_resume_failed",
  "source_binding_missing",
  "live_reuse_failed",
  "non_recoverable",
  "cancelled",
  "context_exhausted",
  "max_output_tokens",
  "turn_failed",
  "budget_exhausted",
  "budget_breached",
  "run_not_running",
  "node_timeout",
  "delegated_on_mismatch",
]);

export interface OutputRepairSummaryProps {
  outputRepair: NodeAttemptOutputRepairPublic | null | undefined;
  sessionPolicy?: string | null;
  sessionFallback?: boolean;
  workspacePolicy?: string | null;
}

function sessionModeKey(mode: OutputRepairDispatchMode):
  | "outputRepairModeLiveReuse"
  | "outputRepairModeSessionResume"
  | "outputRepairModeFreshFallback" {
  switch (mode) {
    case "live_reuse":
      return "outputRepairModeLiveReuse";
    case "session_resume":
      return "outputRepairModeSessionResume";
    case "fresh_fallback":
      return "outputRepairModeFreshFallback";
  }
}

function formatDeficiencyTarget(
  item: OutputRepairDeficiencyRecord,
  labelForCode: (code: OutputDeficiencyCode) => string,
): string {
  const parts: string[] = [labelForCode(item.code)];

  if (item.logicalPath) parts.push(item.logicalPath);
  if (item.fieldPath) parts.push(item.fieldPath);
  if (item.artifactId && !item.logicalPath) parts.push(item.artifactId);
  if (item.missingSections && item.missingSections.length > 0) {
    parts.push(`[${item.missingSections.join(", ")}]`);
  }

  return parts.join(" · ");
}

/**
 * Public-safe presenter for bounded AI output repair progress and history
 * (ADR-252, RWS-07). Renders strictly from server/stream-backed DTO state with
 * zero client polling, and never flashes `Failed` for a repaired attempt.
 */
export function OutputRepairSummary({
  outputRepair,
  sessionPolicy,
  sessionFallback,
  workspacePolicy,
}: OutputRepairSummaryProps): ReactElement | null {
  const t = useTranslations("run");

  if (!outputRepair) return null;

  const labelForDeficiency = (code: OutputDeficiencyCode): string =>
    KNOWN_DEFICIENCY_CODES.has(code)
      ? t(`outputRepairDeficiency.${code}`)
      : code;
  const labelForOutcome = (outcome: string): string =>
    KNOWN_ROUND_OUTCOMES.has(outcome)
      ? t(`outputRepairOutcome.${outcome}`)
      : outcome;
  const labelForDisposition = (value: string): string => {
    if (KNOWN_DISPOSITIONS.has(value)) {
      return t(`outputRepairDisposition.${value}`);
    }
    if (KNOWN_DEFICIENCY_CODES.has(value as OutputDeficiencyCode)) {
      return t(`outputRepairDeficiency.${value}`);
    }

    return value;
  };

  const { status, maxTurns, usedTurns, originalFailure, rounds, disposition } =
    outputRepair;
  const isActive = status === "pending" || status === "running";
  const currentRound = Math.min(Math.max(1, usedTurns), Math.max(1, maxTurns));

  let headline: string;
  let toneClass = "border-line bg-ivory text-ink";

  switch (status) {
    case "pending":
    case "running":
      headline = t("outputRepairProgress", {
        current: currentRound,
        max: maxTurns,
      });
      toneClass = "border-accent-4/40 bg-accent-4-soft text-accent-4";
      break;
    case "repaired":
      headline = t("outputRepairRepaired", { count: usedTurns });
      toneClass = "border-accent-2/40 bg-ivory text-ink";
      break;
    case "exhausted":
      headline = t("outputRepairExhausted", { used: usedTurns, max: maxTurns });
      toneClass = "border-danger/40 bg-ivory text-danger";
      break;
    case "session_unavailable":
      headline = t("outputRepairSessionUnavailable");
      toneClass = "border-amber/40 bg-ivory text-amber";
      break;
    case "cancelled":
      headline = t("outputRepairCancelled");
      toneClass = "border-line bg-ivory text-mute";
      break;
    case "non_recoverable":
    default:
      headline = t("outputRepairNonRecoverable");
      toneClass = "border-danger/40 bg-ivory text-danger";
      break;
  }

  const lastRound = rounds[rounds.length - 1];
  const conversationContinued =
    lastRound !== undefined
      ? lastRound.sessionMode !== "fresh_fallback"
      : sessionPolicy === "resume" && !sessionFallback;
  const workspacePreserved =
    lastRound !== undefined
      ? lastRound.workspacePreserved
      : workspacePolicy === "keep" || workspacePolicy == null;

  return (
    <div
      className={`mt-1.5 grid gap-1.5 rounded-lg border px-2.5 py-2 text-xs ${toneClass}`}
      data-repair-status={status}
      data-testid="output-repair-summary"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          aria-live={isActive ? "polite" : undefined}
          className="font-mono text-[11px] font-semibold"
          data-testid="output-repair-status"
          role={isActive ? "status" : undefined}
        >
          {headline}
        </span>
        <div className="flex flex-wrap gap-1.5 font-mono text-[10px] text-ink-2">
          <span data-testid="output-repair-session-meta">
            {conversationContinued
              ? t("outputRepairSessionContinued")
              : t("outputRepairSessionFresh")}
          </span>
          <span aria-hidden="true">·</span>
          <span data-testid="output-repair-workspace-meta">
            {workspacePreserved
              ? t("outputRepairWorkspacePreserved")
              : t("outputRepairWorkspaceChanged")}
          </span>
        </div>
      </div>

      {status !== "repaired" && originalFailure.summary ? (
        <p
          className="text-[11px] leading-[1.45] text-ink-2"
          data-testid="output-repair-original-failure"
        >
          {originalFailure.summary}
          {disposition ? ` (${labelForDisposition(disposition)})` : ""}
        </p>
      ) : null}

      <details
        className="rounded border border-line bg-paper px-2 py-1 text-ink"
        data-testid="output-repair-history"
      >
        <summary className="cursor-pointer select-none font-mono text-[10.5px] font-semibold text-ink-2">
          {t("outputRepairHistoryToggle", { count: rounds.length })}
        </summary>
        <div className="mt-1.5 grid gap-2 border-t border-line pt-1.5 text-[11px]">
          <div data-testid="output-repair-initial-deficiencies">
            <p className="font-mono text-[10px] font-semibold text-mute">
              {t("outputRepairOriginalFailureLabel")} ({originalFailure.errorCode})
            </p>
            <p className="text-ink-2">{originalFailure.summary}</p>
            {originalFailure.deficiencies.length > 0 ? (
              <ul className="mt-0.5 list-disc pl-4 font-mono text-[10px] text-ink-2">
                {originalFailure.deficiencies.map((item, idx) => (
                  <li
                    key={`${item.code}:${idx}`}
                    data-deficiency-code={item.code}
                  >
                    {formatDeficiencyTarget(item, labelForDeficiency)} —{" "}
                    {item.summary}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {rounds.map((round) => (
            <div
              key={`${round.round}:${round.promptOrdinal}`}
              className="border-t border-line pt-1.5"
              data-testid={`output-repair-round-${round.round}`}
            >
              <p className="font-mono text-[10px] font-semibold text-ink">
                {t("outputRepairRoundHeading", {
                  round: round.round,
                  max: maxTurns,
                })}{" "}
                · {t(sessionModeKey(round.sessionMode))}
                {round.outcome ? ` · ${labelForOutcome(round.outcome)}` : ""}
                {typeof round.durationMs === "number"
                  ? ` · ${round.durationMs}ms`
                  : ""}
              </p>
              {round.resolvedCodes && round.resolvedCodes.length > 0 ? (
                <p className="font-mono text-[10px] text-ink-2">
                  {t("outputRepairResolvedLabel")}:{" "}
                  {round.resolvedCodes.map(labelForDeficiency).join(", ")}
                </p>
              ) : null}
              {round.remainingCodes && round.remainingCodes.length > 0 ? (
                <p className="font-mono text-[10px] text-amber">
                  {t("outputRepairRemainingLabel")}:{" "}
                  {round.remainingCodes.map(labelForDeficiency).join(", ")}
                </p>
              ) : null}
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
