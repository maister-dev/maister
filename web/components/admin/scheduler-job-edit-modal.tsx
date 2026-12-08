"use client";

import type { SchedulerJobKind } from "@/lib/db/schema";
import type {
  SchedulerJobRow,
  SchedulerProjectOption,
} from "@/types/scheduler";
import type { ReactElement } from "react";

import { useId, useMemo, useState } from "react";
import { useTranslations } from "next-intl";

import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { Tabs } from "@/components/navigation/tabs";
import { CronScheduleBuilder } from "@/components/schedules/cron-schedule-builder";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";
import { previewCronSchedule } from "@/lib/run-schedules/cron-builder";
import { getBrowserTimezone } from "@/lib/run-schedules/timezones";
import {
  CREATABLE_SCHEDULER_JOB_KINDS,
  isSeededSingletonSchedulerJob,
  isSystemManagedSchedulerJobKind,
} from "@/lib/scheduler/job-catalog";
import {
  normalizeSchedulerTargetDraft,
  type SchedulerCommandKind,
} from "@/lib/scheduler/job-targets";

const DEFAULT_JOB_CRON = "0 9 * * 1-5";
const MAX_PG_INT4 = 2_147_483_647;
const JOB_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

type FieldErrorKey =
  | "id"
  | "cadence"
  | "maxFailures"
  | "commandUrl"
  | "commandHost"
  | "commandTimeoutMs"
  | "flowTaskId";

function parsePositiveInt4(raw: string): number | null {
  const trimmed = raw.trim();

  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);

  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_PG_INT4) {
    return null;
  }

  return parsed;
}

export type SchedulerJobScheduleMode = "cron" | "interval";

export type CreateSchedulerJobMutationBody = {
  cadenceIntervalSeconds?: number;
  cronExpr?: string;
  timezone?: string;
  id?: string;
  jobKind: SchedulerJobKind;
  maxFailures: number;
  projectId?: string | null;
  target: Record<string, unknown>;
};

export type UpdateSchedulerJobMutationBody = {
  cadenceIntervalSeconds?: number;
  cronExpr?: string;
  timezone?: string;
  enabled: boolean;
  maxFailures: number;
  target?: Record<string, unknown>;
};

export interface SchedulerJobEditModalProps {
  job: SchedulerJobRow | null;
  /** Lock editor to interval-only cadence (used for the 9 global system singletons in SchedulerClockCard). */
  forceIntervalMode?: boolean;
  /** Optional active projects list for scoping newly created engine jobs. */
  projects?: SchedulerProjectOption[];
  /** Optional initial projectId when creating from a project-filtered view. */
  initialProjectId?: string;
  onClose: () => void;
  onSaved: () => void;
}

export function SchedulerJobEditModal({
  job,
  forceIntervalMode = false,
  projects = [],
  initialProjectId = "",
  onClose,
  onSaved,
}: SchedulerJobEditModalProps): ReactElement {
  const tApiErrors = useTranslations("apiErrors");
  const t = useTranslations("adminScheduler");
  const formId = useId();
  const isCreate = job === null;
  const isSingleton = job !== null && isSeededSingletonSchedulerJob(job);
  const intervalOnly = forceIntervalMode || isSingleton;

  const [id, setId] = useState(job?.id ?? "");
  const [jobKind, setJobKind] = useState<SchedulerJobKind>(
    job?.jobKind ?? "system_sweep",
  );
  const [projectId, setProjectId] = useState<string>(
    job?.projectId ??
      (initialProjectId && initialProjectId !== "__global__"
        ? initialProjectId
        : ""),
  );
  const [scheduleMode, setScheduleMode] = useState<SchedulerJobScheduleMode>(
    () => {
      if (intervalOnly) return "interval";
      if (isCreate) return "cron";

      return job.cronExpr ? "cron" : "interval";
    },
  );
  const [cadence, setCadence] = useState(
    String(job?.cadenceIntervalSeconds ?? 60),
  );
  const [cronExpr, setCronExpr] = useState(
    job?.cronExpr?.trim() || DEFAULT_JOB_CRON,
  );
  const [timezone, setTimezone] = useState(
    () => job?.timezone?.trim() || getBrowserTimezone(),
  );
  const [cronDraftInvalid, setCronDraftInvalid] = useState(false);

  const [maxFailures, setMaxFailures] = useState(String(job?.maxFailures ?? 3));
  const [commandKind, setCommandKind] = useState<SchedulerCommandKind>(
    job?.target.commandKind === "console_ping" ? "console_ping" : "http_ping",
  );
  const [commandUrl, setCommandUrl] = useState(
    typeof job?.target.url === "string" ? job.target.url : "",
  );
  const [commandHost, setCommandHost] = useState(
    typeof job?.target.host === "string" ? job.target.host : "",
  );
  const [commandTimeoutMs, setCommandTimeoutMs] = useState(
    typeof job?.target.timeoutMs === "number"
      ? String(job.target.timeoutMs)
      : "",
  );
  const [flowTaskId, setFlowTaskId] = useState(
    typeof job?.target.taskId === "string" ? job.target.taskId : "",
  );
  const [flowRunnerId, setFlowRunnerId] = useState(
    typeof job?.target.runnerId === "string" ? job.target.runnerId : "",
  );
  const [flowBaseBranch, setFlowBaseBranch] = useState(
    typeof job?.target.baseBranch === "string" ? job.target.baseBranch : "",
  );
  const [flowTargetBranch, setFlowTargetBranch] = useState(
    typeof job?.target.targetBranch === "string" ? job.target.targetBranch : "",
  );
  const [enabled, setEnabled] = useState(job ? job.disabledAt === null : true);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<FieldErrorKey, string>>
  >({});
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function clearFieldError(field: FieldErrorKey): void {
    setFieldErrors((current) => {
      if (current[field] === undefined) return current;
      const next = { ...current };

      delete next[field];

      return next;
    });
    setError(null);
  }

  const cronValid = useMemo(() => {
    if (scheduleMode !== "cron") return true;
    if (cronDraftInvalid || cronExpr.trim().length === 0) return false;

    return previewCronSchedule(cronExpr, timezone, { count: 1 }).ok;
  }, [cronDraftInvalid, cronExpr, scheduleMode, timezone]);

  function buildTarget(
    nextFieldErrors: Partial<Record<FieldErrorKey, string>>,
  ): Record<string, unknown> | null {
    if (jobKind === "command") {
      if (commandTimeoutMs.trim().length > 0) {
        const parsedTimeout = Number(commandTimeoutMs.trim());

        if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
          nextFieldErrors.commandTimeoutMs = t("target.timeoutInvalid");
        }
      }
      if (commandKind === "http_ping") {
        const trimmedUrl = commandUrl.trim();

        if (!trimmedUrl) {
          nextFieldErrors.commandUrl = t("target.urlRequired");
        } else {
          try {
            const parsed = new URL(trimmedUrl);

            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
              nextFieldErrors.commandUrl = t("target.urlInvalid");
            }
          } catch {
            nextFieldErrors.commandUrl = t("target.urlInvalid");
          }
        }
      } else if (!commandHost.trim()) {
        nextFieldErrors.commandHost = t("target.hostRequired");
      }
    } else if (jobKind === "flow_run") {
      if (!flowTaskId.trim()) {
        nextFieldErrors.flowTaskId = t("target.taskIdRequired");
      }
    }

    if (
      nextFieldErrors.commandTimeoutMs ||
      nextFieldErrors.commandUrl ||
      nextFieldErrors.commandHost ||
      nextFieldErrors.flowTaskId
    ) {
      return null;
    }

    try {
      return normalizeSchedulerTargetDraft({
        jobKind,
        draft: buildTargetDraft({
          commandHost,
          commandKind,
          commandTimeoutMs,
          commandUrl,
          flowBaseBranch,
          flowRunnerId,
          flowTargetBranch,
          flowTaskId,
          jobKind,
        }),
      });
    } catch {
      if (jobKind === "command" && commandKind === "console_ping") {
        nextFieldErrors.commandHost = t("target.hostInvalid");
      } else {
        setError(t("targetInvalid"));
      }

      return null;
    }
  }

  async function save(): Promise<void> {
    setError(null);
    const nextFieldErrors: Partial<Record<FieldErrorKey, string>> = {};

    const trimmedId = id.trim();

    if (isCreate && trimmedId.length > 0 && !JOB_ID_PATTERN.test(trimmedId)) {
      nextFieldErrors.id = t("idInvalidFormat");
    }

    const shouldSendTarget =
      isCreate || jobKind === "command" || jobKind === "flow_run";
    const target = shouldSendTarget ? buildTarget(nextFieldErrors) : undefined;

    const maxFailuresNum = parsePositiveInt4(maxFailures);

    if (maxFailuresNum === null) {
      nextFieldErrors.maxFailures = t("maxFailuresInvalid");
    }

    let cadenceNum: number | undefined;
    let resolvedCron: string | undefined;
    let resolvedTz: string | undefined;

    if (scheduleMode === "interval") {
      const parsedCadence = parsePositiveInt4(cadence);

      if (parsedCadence === null) {
        nextFieldErrors.cadence = t("cadenceInvalid");
      } else {
        cadenceNum = parsedCadence;
      }
    } else {
      if (
        !cronValid ||
        cronExpr.trim().length === 0 ||
        timezone.trim().length === 0
      ) {
        setError(t("cronInvalid"));
        setFieldErrors(nextFieldErrors);

        return;
      }
      resolvedCron = cronExpr.trim();
      resolvedTz = timezone.trim();
    }

    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors);

      return;
    }

    setFieldErrors({});
    if (target === null || maxFailuresNum === null) return;

    setBusy(true);

    try {
      const res = isCreate
        ? await fetch("/api/admin/scheduler-jobs", {
            body: JSON.stringify(
              buildCreateSchedulerJobMutationBody({
                cadenceIntervalSeconds: cadenceNum,
                cronExpr: resolvedCron,
                timezone: resolvedTz,
                id,
                jobKind,
                maxFailures: maxFailuresNum,
                projectId: projectId.trim() || null,
                target: target ?? {},
              }),
            ),
            headers: { "content-type": "application/json" },
            method: "POST",
          })
        : await fetch(
            `/api/admin/scheduler-jobs/${encodeURIComponent(job.id)}`,
            {
              body: JSON.stringify(
                buildUpdateSchedulerJobMutationBody({
                  cadenceIntervalSeconds: cadenceNum,
                  cronExpr: resolvedCron,
                  timezone: resolvedTz,
                  enabled,
                  maxFailures: maxFailuresNum,
                  target,
                }),
              ),
              headers: { "content-type": "application/json" },
              method: "PATCH",
            },
          );

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      onSaved();
      onClose();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (!job) return;

    setBusy(true);
    setDeleteError(null);

    try {
      const res = await fetch(
        `/api/admin/scheduler-jobs/${encodeURIComponent(job.id)}`,
        {
          method: "DELETE",
        },
      );

      if (!res.ok) {
        setDeleteError(await readApiError(res, tApiErrors));

        return;
      }

      onSaved();
      onClose();
    } catch {
      setDeleteError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  const canDelete =
    job !== null &&
    !forceIntervalMode &&
    !isSystemManagedSchedulerJobKind(job.jobKind) &&
    !isSeededSingletonSchedulerJob(job);

  return (
    <>
      <ModalSurface
        isOpen
        busy={busy}
        closeLabel={t("cancel")}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {canDelete ? (
                <Button
                  disabled={busy}
                  type="button"
                  variant="danger-soft"
                  onClick={() => {
                    setDeleteError(null);
                    setConfirmingDelete(true);
                  }}
                >
                  {t("delete")}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              <Button disabled={busy} type="button" onClick={onClose}>
                {t("cancel")}
              </Button>
              <Button
                disabled={busy || (scheduleMode === "cron" && !cronValid)}
                form={formId}
                type="submit"
                variant="primary"
              >
                {busy ? t("saving") : t("save")}
              </Button>
            </div>
          </div>
        }
        size="lg"
        subtitle={isCreate ? undefined : job.id}
        title={isCreate ? t("createTitle") : t("editTitle")}
        onClose={onClose}
      >
        <form
          noValidate
          className="flex flex-col gap-4"
          id={formId}
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy && (scheduleMode !== "cron" || cronValid)) {
              void save();
            }
          }}
        >
          {isCreate ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField
                description={t("idHint")}
                disabled={busy}
                errorMessage={fieldErrors.id}
                label={t("idLabel")}
                maxLength={128}
                placeholder={t("idPlaceholder")}
                spellCheck={false}
                value={id}
                onChange={(nextValue) => {
                  setId(nextValue);
                  clearFieldError("id");
                }}
              />

              <SelectField
                disabled={busy}
                label={t("kindLabel")}
                options={CREATABLE_SCHEDULER_JOB_KINDS.map((kind) => ({
                  label: t(`kind.${kind}`),
                  value: kind,
                }))}
                value={jobKind}
                onChange={(nextValue) => {
                  setJobKind(nextValue as SchedulerJobKind);
                  setError(null);
                  setFieldErrors({});
                }}
              />
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className={FIELD_LABEL_CLASS}>{t("kindLabel")}</span>
                <span className="rounded-lg border border-line bg-ivory px-3 py-2 font-mono text-[12px] text-ink">
                  {t(`kind.${job.jobKind}`)}
                </span>
              </div>
              <div className="flex flex-col gap-1">
                <span className={FIELD_LABEL_CLASS}>{t("projectLabel")}</span>
                <span className="truncate rounded-lg border border-line bg-ivory px-3 py-2 text-[12.5px] font-medium text-ink">
                  {job.projectName ??
                    job.projectSlug ??
                    t("globalProjectLabel")}
                </span>
              </div>
            </div>
          )}

          {isCreate && projects.length > 0 ? (
            <SelectField
              disabled={busy}
              label={t("projectLabel")}
              options={[
                { label: t("projectOptionalPlaceholder"), value: "" },
                ...projects.map((project) => ({
                  label: project.name,
                  value: project.id,
                })),
              ]}
              testId="scheduler-job-project-select"
              value={projectId}
              onChange={setProjectId}
            />
          ) : null}

          {!intervalOnly ? (
            <div className="flex flex-col gap-2">
              <span className={FIELD_LABEL_CLASS}>
                {t("scheduleModeLabel")}
              </span>
              <Tabs
                activeKey={scheduleMode}
                ariaLabel={t("scheduleModeLabel")}
                disabled={busy}
                items={[
                  {
                    key: "cron",
                    label: t("scheduleModeCron"),
                    testId: "scheduler-job-mode-cron",
                  },
                  {
                    key: "interval",
                    label: t("scheduleModeInterval"),
                    testId: "scheduler-job-mode-interval",
                  },
                ]}
                layout="fill"
                mode="radio"
                size="sm"
                tone="sans"
                onSelect={(nextKey) => {
                  setError(null);
                  setFieldErrors({});
                  setScheduleMode(nextKey as SchedulerJobScheduleMode);
                }}
              />
            </div>
          ) : null}

          {scheduleMode === "cron" && !intervalOnly ? (
            <div className="flex flex-col gap-3">
              <CronScheduleBuilder
                showTimezone
                cronExpr={cronExpr}
                disabled={busy}
                timezone={timezone}
                variant="full"
                onCronChange={setCronExpr}
                onDraftInvalidChange={setCronDraftInvalid}
                onTimezoneChange={setTimezone}
              />
              <div className="max-w-[240px]">
                <TextField
                  isRequired
                  disabled={busy}
                  errorMessage={fieldErrors.maxFailures}
                  label={t("maxFailures")}
                  min={1}
                  step={1}
                  type="number"
                  value={maxFailures}
                  onChange={(nextValue) => {
                    setMaxFailures(nextValue);
                    clearFieldError("maxFailures");
                  }}
                />
              </div>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField
                isRequired
                disabled={busy}
                errorMessage={fieldErrors.cadence}
                label={t("cadence")}
                min={1}
                step={1}
                type="number"
                value={cadence}
                onChange={(nextValue) => {
                  setCadence(nextValue);
                  clearFieldError("cadence");
                }}
              />

              <TextField
                isRequired
                disabled={busy}
                errorMessage={fieldErrors.maxFailures}
                label={t("maxFailures")}
                min={1}
                step={1}
                type="number"
                value={maxFailures}
                onChange={(nextValue) => {
                  setMaxFailures(nextValue);
                  clearFieldError("maxFailures");
                }}
              />
            </div>
          )}

          {!intervalOnly ? (
            <div className="flex flex-col gap-3">
              <span className={FIELD_LABEL_CLASS}>{t("targetLabel")}</span>
              {jobKind === "command" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <SelectField
                    disabled={busy}
                    label={t("target.commandKindLabel")}
                    options={[
                      { label: t("target.httpPing"), value: "http_ping" },
                      { label: t("target.consolePing"), value: "console_ping" },
                    ]}
                    value={commandKind}
                    onChange={(nextValue) => {
                      setCommandKind(nextValue as SchedulerCommandKind);
                      setError(null);
                      setFieldErrors({});
                    }}
                  />

                  <TextField
                    disabled={busy}
                    errorMessage={fieldErrors.commandTimeoutMs}
                    label={t("target.timeoutMsLabel")}
                    min={1}
                    placeholder="5000"
                    step={1}
                    type="number"
                    value={commandTimeoutMs}
                    onChange={(nextValue) => {
                      setCommandTimeoutMs(nextValue);
                      clearFieldError("commandTimeoutMs");
                    }}
                  />

                  {commandKind === "http_ping" ? (
                    <TextField
                      isRequired
                      className="sm:col-span-2"
                      disabled={busy}
                      errorMessage={fieldErrors.commandUrl}
                      label={t("target.urlLabel")}
                      placeholder="https://example.com/healthz"
                      spellCheck={false}
                      value={commandUrl}
                      onChange={(nextValue) => {
                        setCommandUrl(nextValue);
                        clearFieldError("commandUrl");
                      }}
                    />
                  ) : (
                    <TextField
                      isRequired
                      className="sm:col-span-2"
                      disabled={busy}
                      errorMessage={fieldErrors.commandHost}
                      label={t("target.hostLabel")}
                      placeholder="example.com"
                      spellCheck={false}
                      value={commandHost}
                      onChange={(nextValue) => {
                        setCommandHost(nextValue);
                        clearFieldError("commandHost");
                      }}
                    />
                  )}
                </div>
              ) : null}
              {jobKind === "flow_run" ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <TextField
                    isRequired
                    className="sm:col-span-2"
                    disabled={busy}
                    errorMessage={fieldErrors.flowTaskId}
                    label={t("target.taskIdLabel")}
                    placeholder="task-id"
                    spellCheck={false}
                    value={flowTaskId}
                    onChange={(nextValue) => {
                      setFlowTaskId(nextValue);
                      clearFieldError("flowTaskId");
                    }}
                  />

                  <TextField
                    disabled={busy}
                    label={t("target.runnerIdLabel")}
                    placeholder="codex-default"
                    spellCheck={false}
                    value={flowRunnerId}
                    onChange={setFlowRunnerId}
                  />

                  <TextField
                    disabled={busy}
                    label={t("target.baseBranchLabel")}
                    placeholder="main"
                    spellCheck={false}
                    value={flowBaseBranch}
                    onChange={setFlowBaseBranch}
                  />

                  <TextField
                    className="sm:col-span-2"
                    disabled={busy}
                    label={t("target.targetBranchLabel")}
                    placeholder="feature/scheduler"
                    spellCheck={false}
                    value={flowTargetBranch}
                    onChange={setFlowTargetBranch}
                  />
                </div>
              ) : null}
              {jobKind !== "command" && jobKind !== "flow_run" ? (
                <div className="rounded-lg border border-line bg-ivory px-3 py-2 font-mono text-[11px] text-mute">
                  {t("target.noTarget")}
                </div>
              ) : null}
            </div>
          ) : null}

          {!isCreate ? (
            <CheckboxField
              disabled={busy}
              isSelected={enabled}
              onChange={setEnabled}
            >
              {t("enabledLabel")}
            </CheckboxField>
          ) : null}

          {error ? (
            <div
              aria-live="assertive"
              className="rounded-lg border border-danger bg-danger-soft px-3 py-2 font-mono text-[11px] font-semibold text-danger"
              role="alert"
            >
              {error}
            </div>
          ) : null}
        </form>
      </ModalSurface>
      {confirmingDelete ? (
        <ConfirmDeleteDialog
          body={t("deleteConfirm")}
          busy={busy}
          cancelLabel={t("deleteConfirmNo")}
          confirmLabel={t("deleteConfirmYes")}
          error={deleteError}
          testId="scheduler-job-delete-confirm"
          title={t("delete")}
          onClose={() => setConfirmingDelete(false)}
          onConfirm={() => void remove()}
        />
      ) : null}
    </>
  );
}

export function buildCreateSchedulerJobMutationBody(args: {
  cadenceIntervalSeconds?: number;
  cronExpr?: string;
  timezone?: string;
  id: string;
  jobKind: SchedulerJobKind;
  maxFailures: number;
  projectId?: string | null;
  target: Record<string, unknown>;
}): CreateSchedulerJobMutationBody {
  return {
    ...(args.cadenceIntervalSeconds !== undefined
      ? { cadenceIntervalSeconds: args.cadenceIntervalSeconds }
      : {}),
    ...(args.cronExpr !== undefined ? { cronExpr: args.cronExpr } : {}),
    ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
    id: args.id.trim() || undefined,
    jobKind: args.jobKind,
    maxFailures: args.maxFailures,
    ...(args.projectId !== undefined && args.projectId !== null
      ? { projectId: args.projectId }
      : {}),
    target: args.target,
  };
}

export function buildUpdateSchedulerJobMutationBody(args: {
  cadenceIntervalSeconds?: number;
  cronExpr?: string;
  timezone?: string;
  enabled: boolean;
  maxFailures: number;
  target?: Record<string, unknown>;
}): UpdateSchedulerJobMutationBody {
  return {
    ...(args.cadenceIntervalSeconds !== undefined
      ? { cadenceIntervalSeconds: args.cadenceIntervalSeconds }
      : {}),
    ...(args.cronExpr !== undefined ? { cronExpr: args.cronExpr } : {}),
    ...(args.timezone !== undefined ? { timezone: args.timezone } : {}),
    enabled: args.enabled,
    maxFailures: args.maxFailures,
    ...(args.target === undefined ? {} : { target: args.target }),
  };
}

function buildTargetDraft(args: {
  commandHost: string;
  commandKind: SchedulerCommandKind;
  commandTimeoutMs: string;
  commandUrl: string;
  flowBaseBranch: string;
  flowRunnerId: string;
  flowTargetBranch: string;
  flowTaskId: string;
  jobKind: SchedulerJobKind;
}): Record<string, unknown> {
  if (args.jobKind === "command") {
    return args.commandKind === "http_ping"
      ? {
          commandKind: args.commandKind,
          timeoutMs: args.commandTimeoutMs,
          url: args.commandUrl,
        }
      : {
          commandKind: args.commandKind,
          host: args.commandHost,
          timeoutMs: args.commandTimeoutMs,
        };
  }

  if (args.jobKind === "flow_run") {
    return {
      baseBranch: args.flowBaseBranch,
      runnerId: args.flowRunnerId,
      targetBranch: args.flowTargetBranch,
      taskId: args.flowTaskId,
    };
  }

  return {};
}
