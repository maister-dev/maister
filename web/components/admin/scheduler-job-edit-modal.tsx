"use client";

import type { SchedulerJobRow } from "@/components/admin/scheduler-jobs-table";
import type { SchedulerJobKind } from "@/lib/db/schema";
import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import {
  CREATABLE_SCHEDULER_JOB_KINDS,
  isSeededSingletonSchedulerJob,
  isSystemManagedSchedulerJobKind,
} from "@/lib/scheduler/job-catalog";
import {
  normalizeSchedulerTargetDraft,
  type SchedulerCommandKind,
} from "@/lib/scheduler/job-targets";
import { ConfirmDeleteDialog } from "@/components/feedback/confirm-delete-dialog";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";

export type CreateSchedulerJobMutationBody = {
  cadenceIntervalSeconds: number;
  id?: string;
  jobKind: SchedulerJobKind;
  maxFailures: number;
  target: Record<string, unknown>;
};

export type UpdateSchedulerJobMutationBody = {
  cadenceIntervalSeconds: number;
  enabled: boolean;
  maxFailures: number;
  target?: Record<string, unknown>;
};

export interface SchedulerJobEditModalProps {
  job: SchedulerJobRow | null;
  onClose: () => void;
  onSaved: () => void;
}

export function SchedulerJobEditModal({
  job,
  onClose,
  onSaved,
}: SchedulerJobEditModalProps): ReactElement {
  const tApiErrors = useTranslations("apiErrors");
  const t = useTranslations("adminScheduler");
  const isCreate = job === null;

  const [id, setId] = useState(job?.id ?? "");
  const [jobKind, setJobKind] = useState<SchedulerJobKind>(
    job?.jobKind ?? "system_sweep",
  );
  const [cadence, setCadence] = useState(
    String(job?.cadenceIntervalSeconds ?? 60),
  );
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
  const [deleteError, setDeleteError] = useState<string | null>(null);

  function buildTarget(): Record<string, unknown> | null {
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
      setError(t("targetInvalid"));

      return null;
    }
  }

  async function save(): Promise<void> {
    setError(null);

    const shouldSendTarget =
      isCreate || jobKind === "command" || jobKind === "flow_run";
    const target = shouldSendTarget ? buildTarget() : undefined;

    if (target === null) return;

    const cadenceNum = Number.parseInt(cadence, 10);
    const maxFailuresNum = Number.parseInt(maxFailures, 10);

    if (!Number.isInteger(cadenceNum) || cadenceNum < 1) {
      setError(t("cadenceInvalid"));

      return;
    }
    if (!Number.isInteger(maxFailuresNum) || maxFailuresNum < 1) {
      setError(t("maxFailuresInvalid"));

      return;
    }

    setBusy(true);

    try {
      const res = isCreate
        ? await fetch("/api/admin/scheduler-jobs", {
            body: JSON.stringify(
              buildCreateSchedulerJobMutationBody({
                cadenceIntervalSeconds: cadenceNum,
                id,
                jobKind,
                maxFailures: maxFailuresNum,
                target: target ?? {},
              }),
            ),
            headers: { "content-type": "application/json" },
            method: "POST",
          })
        : await fetch(`/api/admin/scheduler-jobs/${job.id}`, {
            body: JSON.stringify(
              buildUpdateSchedulerJobMutationBody({
                cadenceIntervalSeconds: cadenceNum,
                enabled,
                maxFailures: maxFailuresNum,
                target,
              }),
            ),
            headers: { "content-type": "application/json" },
            method: "PATCH",
          });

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
      const res = await fetch(`/api/admin/scheduler-jobs/${job.id}`, {
        method: "DELETE",
      });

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
                disabled={busy}
                type="button"
                variant="primary"
                onClick={() => void save()}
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
        <div className="flex flex-col gap-4">
          {isCreate ? (
            <div className="grid grid-cols-2 gap-3">
              <TextField
                disabled={busy}
                label={t("idLabel")}
                placeholder={t("idPlaceholder")}
                spellCheck={false}
                value={id}
                onChange={setId}
              />

              <SelectField
                disabled={busy}
                label={t("kindLabel")}
                options={CREATABLE_SCHEDULER_JOB_KINDS.map((kind) => ({
                  label: t(`kind.${kind}`),
                  value: kind,
                }))}
                value={jobKind}
                onChange={(nextValue) =>
                  setJobKind(nextValue as SchedulerJobKind)
                }
              />
            </div>
          ) : null}

          <div className="grid grid-cols-2 gap-3">
            <TextField
              disabled={busy}
              label={t("cadence")}
              min={1}
              step={1}
              type="number"
              value={cadence}
              onChange={setCadence}
            />

            <TextField
              disabled={busy}
              label={t("maxFailures")}
              min={1}
              step={1}
              type="number"
              value={maxFailures}
              onChange={setMaxFailures}
            />
          </div>

          <div className="flex flex-col gap-3">
            <span className={FIELD_LABEL_CLASS}>{t("targetLabel")}</span>
            {jobKind === "command" ? (
              <div className="grid grid-cols-2 gap-3">
                <SelectField
                  disabled={busy}
                  label={t("target.commandKindLabel")}
                  options={[
                    { label: t("target.httpPing"), value: "http_ping" },
                    { label: t("target.consolePing"), value: "console_ping" },
                  ]}
                  value={commandKind}
                  onChange={(nextValue) =>
                    setCommandKind(nextValue as SchedulerCommandKind)
                  }
                />

                <TextField
                  disabled={busy}
                  label={t("target.timeoutMsLabel")}
                  min={1}
                  placeholder="5000"
                  step={1}
                  type="number"
                  value={commandTimeoutMs}
                  onChange={setCommandTimeoutMs}
                />

                {commandKind === "http_ping" ? (
                  <TextField
                    className="col-span-2"
                    disabled={busy}
                    label={t("target.urlLabel")}
                    placeholder="https://example.com/healthz"
                    spellCheck={false}
                    value={commandUrl}
                    onChange={setCommandUrl}
                  />
                ) : (
                  <TextField
                    className="col-span-2"
                    disabled={busy}
                    label={t("target.hostLabel")}
                    placeholder="example.com"
                    spellCheck={false}
                    value={commandHost}
                    onChange={setCommandHost}
                  />
                )}
              </div>
            ) : null}
            {jobKind === "flow_run" ? (
              <div className="grid grid-cols-2 gap-3">
                <TextField
                  className="col-span-2"
                  disabled={busy}
                  label={t("target.taskIdLabel")}
                  placeholder="task-id"
                  spellCheck={false}
                  value={flowTaskId}
                  onChange={setFlowTaskId}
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
                  className="col-span-2"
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
              className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
              role="alert"
            >
              {error}
            </div>
          ) : null}
        </div>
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
  cadenceIntervalSeconds: number;
  id: string;
  jobKind: SchedulerJobKind;
  maxFailures: number;
  target: Record<string, unknown>;
}): CreateSchedulerJobMutationBody {
  return {
    cadenceIntervalSeconds: args.cadenceIntervalSeconds,
    id: args.id.trim() || undefined,
    jobKind: args.jobKind,
    maxFailures: args.maxFailures,
    target: args.target,
  };
}

export function buildUpdateSchedulerJobMutationBody(args: {
  cadenceIntervalSeconds: number;
  enabled: boolean;
  maxFailures: number;
  target?: Record<string, unknown>;
}): UpdateSchedulerJobMutationBody {
  return {
    cadenceIntervalSeconds: args.cadenceIntervalSeconds,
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
