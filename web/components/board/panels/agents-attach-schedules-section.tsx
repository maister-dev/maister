"use client";

import type { AgentRecommendedView } from "@/components/board/panels/agents-attach-panel";
import type { DomainEventKind } from "@/lib/domain-events/taxonomy";
import type { ReactElement } from "react";
import type {
  EditableSchedule,
  ScheduleRequestError,
} from "./agents-attach-edit-helpers";

import { useTranslations } from "next-intl";

import { CronScheduleBuilder } from "@/components/schedules/cron-schedule-builder";
import { EventTriggerPicker } from "@/components/schedules/event-trigger-picker";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextareaField } from "@/components/ui/text-field";
import { SCHEDULED_REQUEST_MAX_CODE_POINTS } from "@/lib/agents/scheduled-request";

import { allocateScheduleDraftUid } from "./agents-attach-edit-helpers";

export function AttachSchedulesSection({
  busy,
  schedules,
  recommended,
  eventKinds,
  availableFlows,
  requestLengths,
  requestErrors,
  onAddSchedule,
  onPatchSchedule,
  onRemoveSchedule,
  onCronDraftInvalidChange,
}: {
  busy: boolean;
  schedules: readonly EditableSchedule[];
  recommended: AgentRecommendedView | null;
  eventKinds: string[];
  availableFlows: Array<{ id: string; label: string }>;
  requestLengths: readonly number[];
  requestErrors: readonly ScheduleRequestError[];
  onAddSchedule: (schedule: EditableSchedule) => void;
  onPatchSchedule: (index: number, patch: Partial<EditableSchedule>) => void;
  onRemoveSchedule: (index: number) => void;
  onCronDraftInvalidChange: (uid: string, invalid: boolean) => void;
}): ReactElement {
  const t = useTranslations("agentsAttach");

  return (
    <details
      open
      className="group/section rounded-lg border border-line-soft p-3"
    >
      <summary className="cursor-pointer text-sm font-semibold text-ink">
        {t("schedules")}
      </summary>
      <div className="mt-3 space-y-4">
        <div className="flex items-center justify-end">
          <div className="flex gap-2">
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() =>
                onAddSchedule({
                  uid: allocateScheduleDraftUid(),
                  triggerType: "cron",
                  cronExpr: "*/30 * * * *",
                  timezone: "UTC",
                  eventKinds: [],
                  requestAtLaunch: "",
                  reviewForAssignments: false,
                  shareEventContext: false,
                  enabled: true,
                })
              }
            >
              {t("addCron")}
            </Button>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() =>
                onAddSchedule({
                  uid: allocateScheduleDraftUid(),
                  triggerType: "event",
                  cronExpr: "",
                  timezone: "UTC",
                  eventKinds: [],
                  requestAtLaunch: "",
                  reviewForAssignments: false,
                  shareEventContext: false,
                  enabled: true,
                })
              }
            >
              {t("addEvent")}
            </Button>
            <Button
              disabled={busy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() =>
                onAddSchedule({
                  uid: allocateScheduleDraftUid(),
                  triggerType: "mention",
                  cronExpr: "",
                  timezone: "UTC",
                  eventKinds: [],
                  requestAtLaunch: "",
                  reviewForAssignments: false,
                  shareEventContext: false,
                  enabled: true,
                })
              }
            >
              {t("addMention")}
            </Button>
          </div>
        </div>

        {schedules.length === 0 ? (
          <p className="m-0 text-[12px] text-mute">{t("noSchedules")}</p>
        ) : null}
        {schedules.map((schedule, index) => (
          <article
            key={schedule.uid}
            className="rounded-[10px] border border-line-soft bg-ivory/40 p-3"
          >
            <div className="mb-2 flex items-center justify-between">
              <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-2">
                {schedule.triggerType === "mention"
                  ? t("mentionRow")
                  : schedule.triggerType === "cron"
                    ? t("cronRow")
                    : t("eventRow")}
              </span>
              <div className="flex items-center gap-2">
                <CheckboxField
                  disabled={busy}
                  isSelected={schedule.enabled}
                  onChange={(nextValue) =>
                    onPatchSchedule(index, { enabled: nextValue })
                  }
                >
                  {t("scheduleEnabled")}
                </CheckboxField>
                <Button
                  aria-label={t("removeSchedule")}
                  disabled={busy}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => onRemoveSchedule(index)}
                >
                  ✕
                </Button>
              </div>
            </div>
            {schedule.triggerType !== "mention" ? (
              <div className="mb-3 text-xs text-ink">
                <CheckboxField
                  aria-describedby={`schedule-review-help-${schedule.uid}`}
                  disabled={busy}
                  isSelected={schedule.reviewForAssignments}
                  onChange={(nextValue) =>
                    onPatchSchedule(index, {
                      reviewForAssignments: nextValue,
                    })
                  }
                >
                  {t("reviewForAssignments")}
                </CheckboxField>
                <p
                  className="mt-1 text-mute"
                  id={`schedule-review-help-${schedule.uid}`}
                >
                  {t(
                    schedule.triggerType === "event"
                      ? "reviewEventForAssignmentsHint"
                      : "reviewForAssignmentsHint",
                  )}
                </p>
                {schedule.triggerType === "event" ? (
                  <>
                    <CheckboxField
                      aria-describedby={`schedule-sharing-help-${schedule.uid}`}
                      disabled={busy || !schedule.reviewForAssignments}
                      isSelected={schedule.shareEventContext}
                      onChange={(nextValue) =>
                        onPatchSchedule(index, {
                          shareEventContext: nextValue,
                        })
                      }
                    >
                      {t("shareEventContext")}
                    </CheckboxField>
                    <p
                      className="mt-1 text-mute"
                      id={`schedule-sharing-help-${schedule.uid}`}
                    >
                      {t("shareEventContextHint")}
                    </p>
                  </>
                ) : null}
              </div>
            ) : null}
            {schedule.triggerType === "mention" ? (
              <p className="m-0 text-[12px] leading-[1.45] text-mute">
                {t("mentionHint")}
              </p>
            ) : schedule.triggerType === "cron" ? (
              <div className="flex flex-col gap-3">
                <CronScheduleBuilder
                  showTimezone
                  cronExpr={schedule.cronExpr}
                  disabled={busy}
                  recommendedCron={recommended?.cron ?? null}
                  timezone={schedule.timezone}
                  variant="compact"
                  onCronChange={(nextValue) =>
                    onPatchSchedule(index, { cronExpr: nextValue })
                  }
                  onDraftInvalidChange={(invalid) =>
                    onCronDraftInvalidChange(schedule.uid, invalid)
                  }
                  onTimezoneChange={(nextValue) =>
                    onPatchSchedule(index, { timezone: nextValue })
                  }
                />

                <div className="flex flex-col gap-1">
                  <TextareaField
                    description={t("requestHint", {
                      limit: SCHEDULED_REQUEST_MAX_CODE_POINTS,
                    })}
                    disabled={busy}
                    errorMessage={
                      requestErrors[index]
                        ? t(
                            requestErrors[index] === "length"
                              ? "requestTooLong"
                              : "requestInvalid",
                            { limit: SCHEDULED_REQUEST_MAX_CODE_POINTS },
                          )
                        : null
                    }
                    label={t("requestAtLaunch")}
                    rows={4}
                    value={schedule.requestAtLaunch}
                    onChange={(requestAtLaunch) =>
                      onPatchSchedule(index, { requestAtLaunch })
                    }
                  />
                  <span className="text-xs text-mute">
                    {requestLengths[index]} /{" "}
                    {SCHEDULED_REQUEST_MAX_CODE_POINTS}
                  </span>
                </div>
              </div>
            ) : (
              <EventTriggerPicker
                allowedKinds={eventKinds as readonly DomainEventKind[]}
                availableFlows={availableFlows}
                disabled={busy}
                filters={schedule.eventFilters}
                recommendedEvents={recommended?.events ?? null}
                recommendedFilters={recommended?.eventFilters ?? null}
                selectedEvents={schedule.eventKinds}
                onEventsChange={(kinds) =>
                  onPatchSchedule(index, { eventKinds: kinds })
                }
                onFiltersChange={(filters) =>
                  onPatchSchedule(index, { eventFilters: filters })
                }
              />
            )}
          </article>
        ))}
      </div>
    </details>
  );
}
