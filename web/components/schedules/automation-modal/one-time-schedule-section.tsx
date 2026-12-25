"use client";

import type { OneTimePreflightResult } from "@/components/schedules/automation-modal/automation-schedule-pure";
import type { ScheduledLaunchDisambiguation } from "@/lib/scheduled-launches/types";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { KNOWN_LAUNCH_REASON_KEYS } from "@/components/schedules/automation-modal/automation-schedule-pure";
import { OneTimeScheduleFields } from "@/components/schedules/one-time-schedule-fields";
import { Button } from "@/components/ui/button";

export function OneTimeScheduleSection({
  isCreate,
  taskId,
  loadingLaunchOptions,
  oneTimePreflight,
  onRetryLaunchOptions,
  busy,
  oneTimeTerminal,
  scheduledLocalTime,
  onLocalTimeChange,
  timezone,
  onTimezoneChange,
  disambiguation,
  onDisambiguationChange,
}: {
  isCreate: boolean;
  taskId: string;
  loadingLaunchOptions: boolean;
  oneTimePreflight: OneTimePreflightResult | null;
  onRetryLaunchOptions: () => void;
  busy: boolean;
  oneTimeTerminal: boolean;
  scheduledLocalTime: string;
  onLocalTimeChange: (value: string) => void;
  timezone: string;
  onTimezoneChange: (value: string) => void;
  disambiguation: ScheduledLaunchDisambiguation;
  onDisambiguationChange: (value: ScheduledLaunchDisambiguation) => void;
}): ReactElement {
  const t = useTranslations("scheduleBuilder");

  return (
    <>
      {isCreate && taskId && loadingLaunchOptions ? (
        <p className="font-mono text-[11px] text-mute" role="status">
          {t("modal.loadingLaunchOptions")}
        </p>
      ) : null}

      {isCreate && oneTimePreflight !== null && !oneTimePreflight.ready ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger bg-danger-soft px-3 py-2 text-[12px] text-danger"
          data-testid="one-time-launch-blocked"
          role="alert"
        >
          <span>
            {oneTimePreflight.kind === "fetchFailed"
              ? t("modal.launchOptionsFetchFailed")
              : oneTimePreflight.kind === "flowPublicationRequired"
                ? t("modal.flowPublicationRequired")
                : t("modal.launchNotReady", {
                    reason: KNOWN_LAUNCH_REASON_KEYS.has(
                      oneTimePreflight.reason,
                    )
                      ? t(`modal.launchReasons.${oneTimePreflight.reason}`)
                      : t("modal.launchReasons.unknown"),
                  })}
          </span>
          {oneTimePreflight.kind === "fetchFailed" ? (
            <Button
              data-testid="one-time-launch-retry"
              size="sm"
              type="button"
              variant="secondary"
              onClick={onRetryLaunchOptions}
            >
              {t("modal.retryLaunchOptions")}
            </Button>
          ) : null}
        </div>
      ) : null}

      <OneTimeScheduleFields
        disabled={busy || oneTimeTerminal}
        disambiguation={disambiguation}
        scheduledLocalTime={scheduledLocalTime}
        timezone={timezone}
        onDisambiguationChange={onDisambiguationChange}
        onLocalTimeChange={onLocalTimeChange}
        onTimezoneChange={onTimezoneChange}
      />
    </>
  );
}
