"use client";

import type { ReactElement } from "react";
import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import type {
  ReworkEligibilityReason,
  ReworkTargetPreview,
} from "@/lib/runs/rework-session-types";

import { useId } from "react";
import { useTranslations } from "next-intl";

import { isSessionPolicyLocked } from "@/lib/runs/rework-session-types";

export interface ReworkPolicyPickersProps {
  targetNodeId: string;
  allowedWorkspacePolicies: readonly WorkspacePolicy[];
  workspacePolicy: WorkspacePolicy;
  sessionPolicy: SessionPolicy;
  targetPreview?: ReworkTargetPreview | null;
  disabled?: boolean;
  showSessionPicker?: boolean;
  onWorkspacePolicyChange: (policy: WorkspacePolicy) => void;
  onSessionPolicyChange?: (policy: SessionPolicy) => void;
}

export function resolveInitialSessionPolicyForPreview(
  target: ReworkTargetPreview | undefined,
  workspacePolicy: WorkspacePolicy,
): SessionPolicy {
  if (!target) {
    return workspacePolicy === "keep" ? "resume" : "new_session";
  }

  return target.defaultSessionPolicyByWorkspace[workspacePolicy] ?? "new_session";
}

export function shouldRefreshPreviewOnRespondError(
  status: number,
  reason: unknown,
  code: unknown,
  isReviewRework: boolean,
): boolean {
  if (!isReviewRework || status !== 409) return false;

  return (
    reason === "stale_review_preview_fingerprint" ||
    reason === "workspace_checkpoint_unknown" ||
    code === "PRECONDITION"
  );
}

function eligibilityMessageKey(reason: ReworkEligibilityReason):
  | "reworkEligibilityNoPrior"
  | "reworkEligibilityContextExhausted"
  | "reworkEligibilityAdapterUnsupported"
  | "reworkEligibilitySessionUnavailable"
  | "reworkEligibilityRunnerIncompatible"
  | null {
  switch (reason) {
    case "no_prior_session":
      return "reworkEligibilityNoPrior";
    case "context_exhausted":
      return "reworkEligibilityContextExhausted";
    case "adapter_unsupported":
      return "reworkEligibilityAdapterUnsupported";
    case "session_unavailable":
      return "reworkEligibilitySessionUnavailable";
    case "runner_incompatible":
      return "reworkEligibilityRunnerIncompatible";
    default:
      return null;
  }
}

export function ReworkPolicyPickers({
  targetNodeId,
  allowedWorkspacePolicies,
  workspacePolicy,
  sessionPolicy,
  targetPreview,
  disabled = false,
  showSessionPicker = true,
  onWorkspacePolicyChange,
  onSessionPolicyChange,
}: ReworkPolicyPickersProps): ReactElement {
  const t = useTranslations("run");
  const baseId = useId();
  const wsGroupId = `${baseId}-workspace`;
  const sessionGroupId = `${baseId}-session`;
  const sessionBadgeId = `${baseId}-session-badge`;
  const staleWarnId = `${baseId}-stale-warn`;

  const locked = targetPreview
    ? isSessionPolicyLocked({
        workspacePolicy,
        resolvedSessionPolicy: targetPreview.resolvedSessionPolicy,
        allowSessionOverride: targetPreview.allowSessionOverride,
        eligible: targetPreview.eligibility.eligible,
      })
    : workspacePolicy === "fresh-attempt";

  const ineligibleKey =
    targetPreview && !targetPreview.eligibility.eligible
      ? eligibilityMessageKey(targetPreview.eligibility.reason)
      : null;

  let badgeText: string | null = null;
  if (workspacePolicy === "fresh-attempt") {
    badgeText = t("reworkSessionLockedFreshAttempt");
  } else if (ineligibleKey) {
    badgeText = t(ineligibleKey);
  } else if (
    targetPreview &&
    targetPreview.resolvedSessionPolicy === "new_session" &&
    !targetPreview.allowSessionOverride
  ) {
    badgeText = t("reworkSessionLockedPolicy");
  } else if (
    targetPreview?.eligibility.eligible &&
    targetPreview.eligibility.hint === "previous_turn_hit_output_token_limit"
  ) {
    badgeText = t("reworkSessionHintMaxOutputTokens");
  }

  const showStaleWarning =
    workspacePolicy === "rewind-to-node-checkpoint" &&
    sessionPolicy === "resume";
  const showCheckpointMissing =
    workspacePolicy !== "keep" &&
    targetPreview !== undefined &&
    targetPreview !== null &&
    !targetPreview.hasVerifiedCheckpoint;

  const describedByIds = [
    badgeText ? sessionBadgeId : null,
    showStaleWarning ? staleWarnId : null,
  ]
    .filter((id): id is string => id !== null)
    .join(" ");

  const workspaceLabel = (policy: WorkspacePolicy): string => {
    switch (policy) {
      case "keep":
        return t("reworkWorkspaceKeep");
      case "rewind-to-node-checkpoint":
        return t("reworkWorkspaceRewind");
      case "fresh-attempt":
        return targetNodeId
          ? t("reworkWorkspaceFreshAttempt", { target: targetNodeId })
          : t("reworkWorkspaceFreshAttemptGeneric");
    }
  };

  return (
    <div
      className="grid gap-3 rounded-lg border border-line bg-paper p-3"
      data-testid="rework-policy-pickers"
    >
      {allowedWorkspacePolicies.length > 0 ? (
        <fieldset className="grid gap-1.5" data-testid="rework-workspace-policy">
          <legend className="font-mono text-[11px] font-semibold text-ink-2">
            {t("reworkWorkspaceLabel")}
          </legend>
          {allowedWorkspacePolicies.map((policy) => {
            const optionId = `${wsGroupId}-${policy}`;
            const isDestructive = policy !== "keep";
            const selected = workspacePolicy === policy;

            return (
              <label
                key={policy}
                className={`flex min-h-8 cursor-pointer items-start gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors focus-within:ring-2 focus-within:ring-accent-2 ${
                  selected
                    ? isDestructive
                      ? "border-danger/50 bg-danger/5 text-ink"
                      : "border-accent-2/60 bg-ivory text-ink"
                    : "border-line bg-paper text-ink hover:bg-ivory/70"
                } ${disabled ? "cursor-not-allowed opacity-60" : ""}`}
                htmlFor={optionId}
              >
                <input
                  checked={selected}
                  className="mt-0.5 accent-accent-2"
                  data-testid={`rework-workspace-policy-${policy}`}
                  disabled={disabled}
                  id={optionId}
                  name={wsGroupId}
                  type="radio"
                  value={policy}
                  onChange={() => onWorkspacePolicyChange(policy)}
                />
                <span className={isDestructive ? "text-danger" : undefined}>
                  {workspaceLabel(policy)}
                </span>
              </label>
            );
          })}
          {showCheckpointMissing ? (
            <p
              className="text-xs text-danger"
              data-testid="rework-checkpoint-missing-warning"
              role="alert"
            >
              {t("reworkCheckpointMissingWarning")}
            </p>
          ) : null}
        </fieldset>
      ) : null}

      {showSessionPicker ? (
        <fieldset
          aria-describedby={describedByIds || undefined}
          className="grid gap-1.5 border-t border-line pt-2"
          data-testid="rework-session-policy"
        >
          <legend className="font-mono text-[11px] font-semibold text-ink-2">
            {t("reworkSessionLabel")}
          </legend>
          <label
            className={`flex min-h-8 items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors focus-within:ring-2 focus-within:ring-accent-2 ${
              disabled || locked
                ? "cursor-not-allowed border-line bg-ivory/60 text-mute"
                : sessionPolicy === "resume"
                  ? "cursor-pointer border-accent-2/60 bg-ivory text-ink"
                  : "cursor-pointer border-line bg-paper text-ink hover:bg-ivory/70"
            }`}
            htmlFor={`${sessionGroupId}-resume`}
          >
            <input
              aria-describedby={describedByIds || undefined}
              checked={sessionPolicy === "resume"}
              className="accent-accent-2"
              data-testid="rework-session-policy-resume"
              disabled={disabled || locked}
              id={`${sessionGroupId}-resume`}
              name={sessionGroupId}
              type="radio"
              value="resume"
              onChange={() => onSessionPolicyChange?.("resume")}
            />
            <span className={locked ? "text-mute" : undefined}>
              {t("reworkSessionResume")}
            </span>
          </label>
          <label
            className={`flex min-h-8 items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs transition-colors focus-within:ring-2 focus-within:ring-accent-2 ${
              disabled
                ? "cursor-not-allowed border-line bg-ivory/60 text-mute"
                : sessionPolicy === "new_session"
                  ? "cursor-pointer border-accent-2/60 bg-ivory text-ink"
                  : "cursor-pointer border-line bg-paper text-ink hover:bg-ivory/70"
            }`}
            htmlFor={`${sessionGroupId}-new`}
          >
            <input
              checked={sessionPolicy === "new_session"}
              className="accent-accent-2"
              data-testid="rework-session-policy-new_session"
              disabled={disabled}
              id={`${sessionGroupId}-new`}
              name={sessionGroupId}
              type="radio"
              value="new_session"
              onChange={() => onSessionPolicyChange?.("new_session")}
            />
            <span>{t("reworkSessionNew")}</span>
          </label>
          {badgeText ? (
            <p
              className="rounded border border-line bg-ivory px-2 py-1 font-mono text-[10.5px] text-ink-2"
              data-testid="rework-session-badge"
              id={sessionBadgeId}
              role="status"
            >
              {badgeText}
            </p>
          ) : null}
          {showStaleWarning ? (
            <p
              className="rounded border border-amber/40 bg-ivory px-2 py-1 text-xs text-amber"
              data-testid="rework-stale-context-warning"
              id={staleWarnId}
              role="status"
            >
              {t("reworkStaleContextWarning")}
            </p>
          ) : null}
        </fieldset>
      ) : null}
    </div>
  );
}
