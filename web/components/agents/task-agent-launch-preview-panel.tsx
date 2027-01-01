"use client";

import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type { TaskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { TaskQualificationSourceFailureNotice } from "@/components/agents/task-qualification-source-failure-notice";
import { TaskEnforcementRefusalNotice } from "@/components/board/task-enforcement-refusal-notice";
import { taskLaunchReasonKey } from "@/components/board/task-launch-intent-status";
import { deliveryStrategyMessageKey } from "@/components/runs/delivery-strategy-label";
import { LaunchIsolationPreview } from "@/components/shared/launch-isolation-preview";
import { Button } from "@/components/ui/button";

export {
  isValidAgentLaunchPreviewSnapshot,
  parseAgentLaunchPreviewError,
  useTaskAgentLaunchPreview,
  type ParsedAgentLaunchPreviewError,
} from "./use-task-agent-launch-preview";

export function TaskAgentLaunchPreviewPanel({
  currentPreview,
  previewFailed,
  canPublishBranch,
  publishesBranch,
  isReplacement,
  blockedIsolationSlot,
  hostChoicesCount,
  currentLaunchRefusal,
  enforcementRefusal,
  currentPreviewRefusal,
  intentErrorReason,
  intentEnforcementRefusal,
  intentErrorPublicReason,
  refreshedAfterConflict,
  settingsStale,
  busy,
  onResetPreview,
}: {
  currentPreview: TaskLaunchOptionsSnapshot | null;
  previewFailed: boolean;
  canPublishBranch: boolean;
  publishesBranch: boolean;
  isReplacement: boolean;
  blockedIsolationSlot:
    | NonNullable<TaskLaunchOptionsSnapshot["isolation"]>["slots"][number]
    | undefined;
  hostChoicesCount: number;
  currentLaunchRefusal: string | null;
  enforcementRefusal: NodeEnforcementRefusal | null;
  currentPreviewRefusal: string | null;
  intentErrorReason: string | null;
  intentEnforcementRefusal: NodeEnforcementRefusal | null | undefined;
  intentErrorPublicReason: string | null;
  refreshedAfterConflict: boolean;
  settingsStale: boolean;
  busy: boolean;
  onResetPreview: () => void;
}): ReactElement {
  const t = useTranslations("launch");
  const qualification = currentPreview?.qualification;
  const explanation =
    qualification?.freshness === "current" && qualification.decision === "ready"
      ? "triageAccepted"
      : qualification?.freshness === "stale"
        ? "triageStale"
        : qualification?.sourceFailure ||
            qualification?.candidate?.publicationReason ===
              "qualification_source_failed"
          ? "triageFailed"
          : qualification?.decision && qualification.decision !== "ready"
            ? "triageNegative"
            : "triageMissing";

  return (
    <>
      {currentPreview?.competingLaunch ? (
        <p role="status">{t("admission.reason.alreadyReserved")}</p>
      ) : null}
      {currentPreview?.target ? (
        <>
          {currentPreview.target.flowRefId ? (
            <p>
              {t("flow")}: {currentPreview.target.flowRefId}
            </p>
          ) : null}
          <p role="status">
            {t("agent.selectedModel", {
              model: currentPreview.target.sessions
                .map((slot) => slot.model)
                .join(", "),
            })}
          </p>
          <p>
            {t("admission.revision")}: {currentPreview.taskRevision}
          </p>
          {canPublishBranch ? (
            <dl className="grid gap-2 text-sm sm:grid-cols-3">
              <div>
                <dt className="text-mute">{t("admission.delivery")}</dt>
                <dd>
                  {t(
                    deliveryStrategyMessageKey(
                      publishesBranch
                        ? "publish_branch"
                        : currentPreview.target.deliveryPolicy.strategy,
                    ),
                  )}
                </dd>
              </div>
              {!publishesBranch ? (
                <div>
                  <dt className="text-mute">{t("admission.target")}</dt>
                  <dd>{currentPreview.target.targetBranch}</dd>
                </div>
              ) : null}
              <div>
                <dt className="text-mute">{t("admission.promotion")}</dt>
                <dd>
                  {t(
                    publishesBranch ||
                      (currentPreview.target.autoPromote &&
                        currentPreview.target.deliveryPolicy.trigger ===
                          "auto_on_ready")
                      ? "triggerAutoOnReady"
                      : "triggerManual",
                  )}
                </dd>
              </div>
            </dl>
          ) : (
            <p>{t("nonCodeReport")}</p>
          )}
          <p role="note">{t(`admission.${explanation}`)}</p>
          {currentPreview.target.continuationSupport
            ?.writableResumeSupported === false ? (
            <p
              className="rounded-md border border-attention/40 bg-attention-soft px-2.5 py-1.5 text-xs text-attention"
              role="note"
            >
              {t("writableResumeUnsupportedNotice")}
            </p>
          ) : null}
          {qualification?.sourceFailure ? (
            <TaskQualificationSourceFailureNotice
              failure={qualification.sourceFailure}
            />
          ) : null}
        </>
      ) : !previewFailed ? (
        <p role="status">{t("loading")}</p>
      ) : null}
      {isReplacement ? <p role="note">{t("admission.replaceHint")}</p> : null}
      {!previewFailed && currentPreview?.isolation?.slots.length ? (
        <LaunchIsolationPreview
          isolation={currentPreview.isolation}
          slotsMeta={currentPreview.target?.sessions.map((slot) => ({
            slotKey: slot.sessionName,
            label: slot.sessionName,
          }))}
        />
      ) : null}
      {!previewFailed &&
      blockedIsolationSlot?.action === "choose_host" &&
      hostChoicesCount === 0 ? (
        <p className="text-xs text-mute" role="note">
          {t("executionHostUnavailableHint")}
        </p>
      ) : null}
      {!previewFailed &&
      currentLaunchRefusal &&
      !blockedIsolationSlot?.reason ? (
        <p className="text-xs text-danger" role="alert">
          {t(taskLaunchReasonKey(currentLaunchRefusal))}
        </p>
      ) : null}
      {previewFailed ? (
        <div>
          {enforcementRefusal ? (
            <TaskEnforcementRefusalNotice refusal={enforcementRefusal} />
          ) : currentPreviewRefusal ? (
            <p role="alert">{t(taskLaunchReasonKey(currentPreviewRefusal))}</p>
          ) : (
            <p role="alert">{t("optionsError")}</p>
          )}
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={onResetPreview}
          >
            {t("retryPreview")}
          </Button>
        </div>
      ) : null}
      {intentErrorReason === "flow_settings_enforcement_refused" &&
      intentEnforcementRefusal ? (
        <TaskEnforcementRefusalNotice refusal={intentEnforcementRefusal} />
      ) : intentErrorPublicReason &&
        !(
          intentErrorReason === "launch_settings_changed" &&
          refreshedAfterConflict
        ) ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-danger" role="alert">
            {t(taskLaunchReasonKey(intentErrorPublicReason))}
          </p>
          {settingsStale ? (
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onResetPreview}
            >
              {t("refreshPreview")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
