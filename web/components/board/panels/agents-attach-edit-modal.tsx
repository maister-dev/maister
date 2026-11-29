"use client";

import type { ReactElement } from "react";
import type {
  AttachScheduleView,
  AttachedAgentRow,
  AutoApplyMode,
  ExecutionPolicyOverrideView,
  OnBudgetBreachMode,
} from "@/components/board/panels/agents-attach-panel";
import type { AgentConfigParam } from "@/lib/agents/definition";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import {
  normalizeScheduledRequest,
  SCHEDULED_REQUEST_MAX_CODE_POINTS,
} from "@/lib/agents/scheduled-request";
import { fieldRecipe } from "@/components/ui/primitives";
import { MaisterError } from "@/lib/errors-core";
import { useLatestRef } from "@/lib/use-latest-ref";

// (ADR-111) Seed each control from the effective value: the instance config
// value when the operator set one, else the declared default. A param with
// neither is left blank (string/number) or false (boolean).
function seedConfigValues(
  schema: AgentConfigParam[] | null,
  instance: Record<string, unknown> | null,
): Record<string, unknown> {
  const seeded: Record<string, unknown> = {};

  for (const param of schema ?? []) {
    if (instance && Object.prototype.hasOwnProperty.call(instance, param.key)) {
      seeded[param.key] = instance[param.key];
    } else if (param.default !== undefined) {
      seeded[param.key] = param.default;
    } else {
      seeded[param.key] = param.type === "boolean" ? false : "";
    }
  }

  return seeded;
}

export async function sendJson(
  url: string,
  method: string,
  body?: unknown,
): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (!res.ok) {
    const payload = (await res.json().catch(() => null)) as {
      message?: string;
    } | null;

    throw new Error(payload?.message ?? `request failed: ${res.status}`);
  }
}

type EditableSchedule = {
  id?: string;
  triggerType: "cron" | "event" | "mention";
  cronExpr: string;
  timezone: string;
  eventKinds: string[];
  requestAtLaunch: string;
  reviewForAssignments: boolean;
  shareEventContext: boolean;
  enabled: boolean;
};

function toEditable(s: AttachScheduleView): EditableSchedule {
  return {
    id: s.id,
    triggerType: s.triggerType,
    cronExpr: s.cronExpr ?? "",
    timezone: s.timezone ?? "UTC",
    eventKinds: s.eventKinds ?? [],
    requestAtLaunch: s.requestAtLaunch ?? "",
    reviewForAssignments: s.assignmentReview != null,
    shareEventContext:
      s.assignmentReview?.schemaVersion === 2 &&
      s.assignmentReview.sourceSharing === "producing_run",
    enabled: s.enabled,
  };
}

export function AttachEditModal({
  slug,
  row,
  runners,
  eventKinds,
  attachAgentId,
  onClose,
  onSaved,
}: {
  slug: string;
  row: AttachedAgentRow;
  runners: Array<{ id: string; label: string }>;
  eventKinds: string[];
  // Attach mode (RD5): Save POSTs the attachment first, then the bindings.
  attachAgentId?: string;
  onClose: () => void;
  onSaved: (change?: {
    agentId: string;
    runnerId: string | null;
    runnerChanged: boolean;
  }) => void;
}): ReactElement {
  const t = useTranslations("agentsAttach");
  const rec = row.agent.recommended;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(row.enabled);
  const [runnerOverrideId, setRunnerOverrideId] = useState(
    row.runnerOverrideId ?? "",
  );
  // (ADR-106) Per-instance policy overrides. "" → inherit (clears the column on
  // Save → effective resolution falls back to the agent `recommended`).
  const [branchBase, setBranchBase] = useState(row.branchBase ?? "");
  const [autoApply, setAutoApply] = useState<"" | AutoApplyMode>(
    row.executionPolicyOverride?.autoApply ?? "",
  );
  const [onBudgetBreach, setOnBudgetBreach] = useState<"" | OnBudgetBreachMode>(
    row.executionPolicyOverride?.onBudgetBreach ?? "",
  );
  const [schedules, setSchedules] = useState<EditableSchedule[]>(
    row.schedules.map(toEditable),
  );
  const configSchema = row.agent.configSchema ?? [];
  const [configValues, setConfigValues] = useState<Record<string, unknown>>(
    () => seedConfigValues(row.agent.configSchema, row.config),
  );
  // (ADR-122) Project Brain grants for this link. Read gates memory_recall,
  // write gates memory_retain (separate axis — a read grant never opens write).
  const [canReadBrain, setCanReadBrain] = useState(row.canReadBrain);
  const [canWriteBrain, setCanWriteBrain] = useState(row.canWriteBrain);
  const [memoryEnabled, setMemoryEnabled] = useState(row.memoryEnabled);
  const [memoryWritePolicy, setMemoryWritePolicy] = useState(
    row.memoryWritePolicy ?? "auto",
  );
  // (ADR-156) Cross-project reach. The grant only applies to an ENABLED
  // attachment, so the control follows the LIVE `enabled` state above rather
  // than the persisted row: granting on an attachment the operator is switching
  // off in the same save would be "grantable now, ineffective later".
  const [crossProjectReach, setCrossProjectReach] = useState(
    row.crossProjectReach,
  );
  const sharesSession = row.agent.mode === "subagent";
  const reachInert = !enabled;

  function setConfigValue(key: string, value: unknown): void {
    setConfigValues((current) => ({ ...current, [key]: value }));
  }

  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useLatestRef(onClose);

  useEffect(() => {
    restoreFocusRef.current = document.activeElement as HTMLElement | null;

    const focusable = (): HTMLElement[] =>
      dialogRef.current
        ? Array.from(
            dialogRef.current.querySelectorAll<HTMLElement>(
              'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];

    focusable()[0]?.focus();

    const previousOverflow = document.body.style.overflow;

    document.body.style.overflow = "hidden";

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();

        return;
      }

      if (event.key !== "Tab") return;

      const items = focusable();

      if (items.length === 0) return;

      const first = items[0];
      const last = items[items.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      restoreFocusRef.current?.focus();
    };
  }, []);

  function patchSchedule(
    index: number,
    patch: Partial<EditableSchedule>,
  ): void {
    setSchedules((current) =>
      current.map((s, i) => (i === index ? { ...s, ...patch } : s)),
    );
  }

  function toggleKind(index: number, kind: string): void {
    setSchedules((current) =>
      current.map((s, i) =>
        i === index
          ? {
              ...s,
              eventKinds: s.eventKinds.includes(kind)
                ? s.eventKinds.filter((k) => k !== kind)
                : [...s.eventKinds, kind],
            }
          : s,
      ),
    );
  }

  // (ADR-151) A mention row is a bare grant — it has nothing to fill in, so it
  // is always valid; only cron and event rows carry required input.
  const requestLengths = schedules.map(
    (schedule) =>
      [...schedule.requestAtLaunch.replace(/\r\n?/g, "\n").trim()].length,
  );
  const requestErrors = schedules.map(
    (schedule, index): "length" | "invalid" | null => {
      if (schedule.triggerType !== "cron") return null;
      if (requestLengths[index] > SCHEDULED_REQUEST_MAX_CODE_POINTS)
        return "length";
      try {
        normalizeScheduledRequest(schedule.requestAtLaunch);

        return null;
      } catch (error) {
        if (error instanceof MaisterError) return "invalid";
        throw error;
      }
    },
  );
  const valid =
    requestErrors.every((error) => error === null) &&
    schedules.every((s) => {
      if (s.triggerType === "mention") return true;

      return s.triggerType === "cron"
        ? s.cronExpr.trim() !== "" && s.timezone.trim() !== ""
        : s.eventKinds.length > 0;
    });

  async function save(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      if (attachAgentId) {
        await sendJson(`/api/projects/${slug}/agents`, "POST", {
          agentId: attachAgentId,
          enabled,
          runnerOverrideId: runnerOverrideId === "" ? null : runnerOverrideId,
        });
      }

      const policyOverride: ExecutionPolicyOverrideView | null =
        autoApply === "" && onBudgetBreach === ""
          ? null
          : {
              ...(autoApply !== "" ? { autoApply } : {}),
              ...(onBudgetBreach !== "" ? { onBudgetBreach } : {}),
            };

      await sendJson(`/api/projects/${slug}/agents/${row.agent.id}`, "PATCH", {
        enabled,
        runnerOverrideId: runnerOverrideId === "" ? null : runnerOverrideId,
        branchBase: branchBase.trim() === "" ? null : branchBase.trim(),
        executionPolicyOverride: policyOverride,
        // (ADR-122) Fold the Brain grants into the SAME aggregating PATCH.
        canReadBrain,
        canWriteBrain,
        ...(sharesSession ? {} : { memoryEnabled, memoryWritePolicy }),
        // (ADR-156) Always sent, never conditionally omitted: an explicit value
        // both grants and revokes, so the saved state is exactly what the
        // operator sees. While the attachment is disabled the control is inert,
        // so this re-sends the stored value — it neither re-grants nor silently
        // revokes a grant the operator never touched.
        crossProjectReach,
        // (ADR-111) Fold the per-instance config into the SAME aggregating
        // PATCH; omit the field entirely when nothing is declared.
        ...(configSchema.length > 0 ? { configValues } : {}),
        schedulesRevision: row.schedulesRevision,
        schedules: schedules.map((s) => {
          if (s.triggerType === "mention") {
            return {
              ...(s.id ? { id: s.id } : {}),
              triggerType: "mention",
              requestAtLaunch: null,
              enabled: s.enabled,
            };
          }

          return s.triggerType === "cron"
            ? {
                ...(s.id ? { id: s.id } : {}),
                triggerType: "cron",
                cronExpr: s.cronExpr.trim(),
                timezone: s.timezone.trim(),
                requestAtLaunch: normalizeScheduledRequest(s.requestAtLaunch),
                ...(s.reviewForAssignments
                  ? { reviewForAssignments: true }
                  : {}),
                enabled: s.enabled,
              }
            : {
                ...(s.id ? { id: s.id } : {}),
                triggerType: "event",
                eventKinds: s.eventKinds,
                requestAtLaunch: null,
                ...(s.reviewForAssignments
                  ? {
                      reviewForAssignments: true,
                      ...(s.shareEventContext
                        ? { shareEventContext: true }
                        : {}),
                    }
                  : {}),
                enabled: s.enabled,
              };
        }),
      });
      onSaved({
        agentId: row.agent.id,
        runnerId: runnerOverrideId === "" ? null : runnerOverrideId,
        runnerChanged:
          !attachAgentId &&
          enabled &&
          (runnerOverrideId || null) !== row.runnerOverrideId,
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const inputClass = fieldRecipe({ size: "md" });
  const textareaClass = fieldRecipe({ multiline: true, size: "md" });
  const fieldLabel =
    "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";

  // The inherit option names what an unset field resolves to (the agent
  // `recommended`), so leaving it untouched is an informed choice.
  const autoApplyInheritLabel = rec?.executionPolicy?.autoApply
    ? `${t("autoApplyInherit")} (${rec.executionPolicy.autoApply})`
    : t("autoApplyInherit");
  const budgetInheritLabel = rec?.executionPolicy?.onBudgetBreach
    ? `${t("budgetInherit")} (${rec.executionPolicy.onBudgetBreach})`
    : t("budgetInherit");

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
      <button
        aria-label={t("cancel")}
        className="absolute inset-0 cursor-default bg-[rgba(22,20,15,0.45)] backdrop-blur-sm"
        tabIndex={-1}
        type="button"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        aria-labelledby="attach-edit-title"
        aria-modal="true"
        className="relative flex max-h-[88vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[14px] border border-line bg-paper shadow-[var(--shadow-lg)]"
        role="dialog"
      >
        <header className="flex items-center justify-between border-b border-line px-5 py-4">
          <h2
            className="m-0 text-[15px] font-semibold text-ink"
            id="attach-edit-title"
          >
            {t("editTitle")} — {row.agent.id}
          </h2>
          <button
            aria-label={t("cancel")}
            className="rounded-md border border-line px-2 py-1 text-[12px] text-ink"
            type="button"
            onClick={onClose}
          >
            ✕
          </button>
        </header>

        <div className="flex flex-col gap-3.5 overflow-y-auto px-5 py-4">
          <label className="inline-flex items-center gap-2 font-mono text-[12px] text-ink">
            <input
              checked={enabled}
              type="checkbox"
              onChange={(event) => setEnabled(event.target.checked)}
            />
            {t("linkEnabled")}
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={fieldLabel}>{t("runnerOverride")}</span>
            <select
              aria-label={t("runnerOverride")}
              className={inputClass}
              value={runnerOverrideId}
              onChange={(event) => setRunnerOverrideId(event.target.value)}
            >
              <option value="">{t("runnerNone")}</option>
              {runners.map((runner) => (
                <option key={runner.id} value={runner.id}>
                  {runner.label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={fieldLabel}>{t("branchBase")}</span>
            <input
              className={inputClass}
              placeholder={rec?.branchBase ?? t("branchBaseInherit")}
              value={branchBase}
              onChange={(event) => setBranchBase(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={fieldLabel}>{t("autoApply")}</span>
            <select
              className={inputClass}
              value={autoApply}
              onChange={(event) =>
                setAutoApply(event.target.value as "" | AutoApplyMode)
              }
            >
              <option value="">{autoApplyInheritLabel}</option>
              <option value="off">{t("autoApplyOff")}</option>
              <option value="permissions">{t("autoApplyPermissions")}</option>
              <option value="full">{t("autoApplyFull")}</option>
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={fieldLabel}>{t("onBudgetBreach")}</span>
            <select
              className={inputClass}
              value={onBudgetBreach}
              onChange={(event) =>
                setOnBudgetBreach(event.target.value as "" | OnBudgetBreachMode)
              }
            >
              <option value="">{budgetInheritLabel}</option>
              <option value="escalate">{t("budgetEscalate")}</option>
              <option value="terminate">{t("budgetTerminate")}</option>
              <option value="terminate_restorable">
                {t("budgetTerminateRestorable")}
              </option>
            </select>
          </label>

          <section className="flex flex-col gap-2" data-testid="brain-section">
            <span className={fieldLabel}>{t("brainSection")}</span>
            <label className="inline-flex items-center gap-2 font-mono text-[12px] text-ink">
              <input
                checked={canReadBrain}
                data-testid="brain-read"
                type="checkbox"
                onChange={(event) => setCanReadBrain(event.target.checked)}
              />
              {t("brainRead")}
            </label>
            <label className="inline-flex items-center gap-2 font-mono text-[12px] text-ink">
              <input
                checked={canWriteBrain}
                data-testid="brain-write"
                type="checkbox"
                onChange={(event) => setCanWriteBrain(event.target.checked)}
              />
              {t("brainWrite")}
            </label>
            <label
              className={`inline-flex items-center gap-2 font-mono text-[12px] ${
                sharesSession ? "text-mute" : "text-ink"
              }`}
            >
              <input
                checked={memoryEnabled && !sharesSession}
                data-testid="memory-enabled"
                disabled={sharesSession}
                type="checkbox"
                onChange={(event) => setMemoryEnabled(event.target.checked)}
              />
              {t("memoryToggle")}
            </label>
            {memoryEnabled && !sharesSession ? (
              <label className="inline-flex items-center gap-2 font-mono text-[12px] text-ink">
                <input
                  checked={memoryWritePolicy === "review"}
                  type="checkbox"
                  onChange={(event) =>
                    setMemoryWritePolicy(
                      event.target.checked ? "review" : "auto",
                    )
                  }
                />
                {t("reviewMemoryWrites")}
              </label>
            ) : null}
            {sharesSession ? (
              <p className="m-0 font-mono text-[11px] text-mute">
                {t("memorySharedSession")}
              </p>
            ) : null}
          </section>

          {/* (ADR-156) Cross-project reach — a security grant, so the copy names
              the whole admitted set AND what it never admits. */}
          <section
            className="flex flex-col gap-2"
            data-testid="cross-project-section"
          >
            <span className={fieldLabel}>{t("crossProjectSection")}</span>
            <label
              className={`inline-flex items-center gap-2 font-mono text-[12px] ${
                reachInert ? "text-mute" : "text-ink"
              }`}
            >
              <input
                checked={crossProjectReach}
                data-testid="cross-project-reach"
                disabled={reachInert}
                type="checkbox"
                onChange={(event) => setCrossProjectReach(event.target.checked)}
              />
              {t("crossProjectToggle")}
            </label>
            <p className="m-0 font-mono text-[11px] text-mute">
              {t("crossProjectAdmits")}
            </p>
            <p className="m-0 font-mono text-[11px] text-mute">
              {t("crossProjectDenies")}
            </p>
            {/* State as a glyph, never a word: ✓ while the grant is live, and
                the amber reason whenever the control is inert — a disabled
                control without its reason teaches nothing (D22). */}
            <p
              aria-live="polite"
              className="m-0 font-mono text-[11px]"
              data-testid="cross-project-state"
            >
              {reachInert ? (
                <span className="text-amber-2">
                  <span aria-hidden="true">⚠</span> {t("crossProjectInert")}
                </span>
              ) : crossProjectReach ? (
                <span className="text-good">
                  <span aria-hidden="true">✓</span> {t("crossProjectActive")}
                </span>
              ) : null}
            </p>
          </section>

          {configSchema.length > 0 ? (
            <section
              className="flex flex-col gap-2.5"
              data-testid="config-section"
            >
              <span className={fieldLabel}>{t("configuration")}</span>
              {configSchema.map((param) => (
                <ConfigField
                  key={param.key}
                  inputClass={inputClass}
                  param={param}
                  value={configValues[param.key]}
                  onChange={(value) => setConfigValue(param.key, value)}
                />
              ))}
            </section>
          ) : null}

          <div className="flex items-center justify-between">
            <span className={fieldLabel}>{t("schedules")}</span>
            <div className="flex gap-2">
              <button
                className="h-8 rounded-[8px] border border-line px-2.5 text-[11.5px] font-semibold text-ink"
                type="button"
                onClick={() =>
                  setSchedules((current) => [
                    ...current,
                    {
                      triggerType: "cron",
                      cronExpr: "*/30 * * * *",
                      timezone: "UTC",
                      eventKinds: [],
                      requestAtLaunch: "",
                      reviewForAssignments: false,
                      shareEventContext: false,
                      enabled: true,
                    },
                  ])
                }
              >
                {t("addCron")}
              </button>
              <button
                className="h-8 rounded-[8px] border border-line px-2.5 text-[11.5px] font-semibold text-ink"
                type="button"
                onClick={() =>
                  setSchedules((current) => [
                    ...current,
                    {
                      triggerType: "event",
                      cronExpr: "",
                      timezone: "UTC",
                      eventKinds: [],
                      requestAtLaunch: "",
                      reviewForAssignments: false,
                      shareEventContext: false,
                      enabled: true,
                    },
                  ])
                }
              >
                {t("addEvent")}
              </button>
              <button
                className="h-8 rounded-[8px] border border-line px-2.5 text-[11.5px] font-semibold text-ink"
                type="button"
                onClick={() =>
                  setSchedules((current) => [
                    ...current,
                    {
                      triggerType: "mention",
                      cronExpr: "",
                      timezone: "UTC",
                      eventKinds: [],
                      requestAtLaunch: "",
                      reviewForAssignments: false,
                      shareEventContext: false,
                      enabled: true,
                    },
                  ])
                }
              >
                {t("addMention")}
              </button>
            </div>
          </div>

          {schedules.length === 0 ? (
            <p className="m-0 text-[12px] text-mute">{t("noSchedules")}</p>
          ) : null}
          {schedules.map((schedule, index) => (
            <article
              key={index}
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
                  <label className="inline-flex items-center gap-1.5 font-mono text-[11px] text-ink">
                    <input
                      checked={schedule.enabled}
                      type="checkbox"
                      onChange={(event) =>
                        patchSchedule(index, { enabled: event.target.checked })
                      }
                    />
                    {t("scheduleEnabled")}
                  </label>
                  <button
                    aria-label={t("removeSchedule")}
                    className="rounded-md border border-line px-2 py-0.5 text-[11px] text-ink"
                    type="button"
                    onClick={() =>
                      setSchedules((current) =>
                        current.filter((_, i) => i !== index),
                      )
                    }
                  >
                    ✕
                  </button>
                </div>
              </div>
              {schedule.triggerType !== "mention" ? (
                <div className="mb-3 text-xs text-ink">
                  <label className="flex items-start gap-2">
                    <input
                      aria-describedby={`schedule-review-help-${index}`}
                      checked={schedule.reviewForAssignments}
                      type="checkbox"
                      onChange={(event) =>
                        patchSchedule(index, {
                          reviewForAssignments: event.target.checked,
                        })
                      }
                    />
                    {t("reviewForAssignments")}
                  </label>
                  <p
                    className="mt-1 text-mute"
                    id={`schedule-review-help-${index}`}
                  >
                    {t(
                      schedule.triggerType === "event"
                        ? "reviewEventForAssignmentsHint"
                        : "reviewForAssignmentsHint",
                    )}
                  </p>
                  {schedule.triggerType === "event" ? (
                    <>
                      <label className="mt-2 flex items-start gap-2">
                        <input
                          aria-describedby={`schedule-sharing-help-${index}`}
                          checked={schedule.shareEventContext}
                          disabled={!schedule.reviewForAssignments}
                          type="checkbox"
                          onChange={(event) =>
                            patchSchedule(index, {
                              shareEventContext: event.target.checked,
                            })
                          }
                        />
                        {t("shareEventContext")}
                      </label>
                      <p
                        className="mt-1 text-mute"
                        id={`schedule-sharing-help-${index}`}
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
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <label className="flex flex-col gap-1">
                    <span className={fieldLabel}>{t("cronExpr")}</span>
                    <input
                      className={inputClass}
                      value={schedule.cronExpr}
                      onChange={(event) =>
                        patchSchedule(index, { cronExpr: event.target.value })
                      }
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className={fieldLabel}>{t("timezone")}</span>
                    <input
                      className={inputClass}
                      value={schedule.timezone}
                      onChange={(event) =>
                        patchSchedule(index, { timezone: event.target.value })
                      }
                    />
                  </label>

                  <label className="flex flex-col gap-1 sm:col-span-2">
                    <span className={fieldLabel}>{t("requestAtLaunch")}</span>
                    <textarea
                      aria-describedby={`schedule-request-help-${index}`}
                      aria-invalid={requestErrors[index] !== null}
                      aria-label={t("requestAtLaunch")}
                      className={textareaClass}
                      rows={4}
                      value={schedule.requestAtLaunch}
                      onChange={(event) =>
                        patchSchedule(index, {
                          requestAtLaunch: event.target.value,
                        })
                      }
                    />
                    <span
                      className="text-xs text-mute"
                      id={`schedule-request-help-${index}`}
                    >
                      {t("requestHint", {
                        limit: SCHEDULED_REQUEST_MAX_CODE_POINTS,
                      })}
                    </span>
                    <span className="text-xs text-mute">
                      {requestLengths[index]} /{" "}
                      {SCHEDULED_REQUEST_MAX_CODE_POINTS}
                    </span>
                    {requestErrors[index] ? (
                      <span className="text-xs text-danger" role="alert">
                        {t(
                          requestErrors[index] === "length"
                            ? "requestTooLong"
                            : "requestInvalid",
                          { limit: SCHEDULED_REQUEST_MAX_CODE_POINTS },
                        )}
                      </span>
                    ) : null}
                  </label>
                </div>
              ) : (
                <fieldset className="m-0 border-0 p-0">
                  <legend className={fieldLabel}>{t("eventKinds")}</legend>
                  <div className="mt-1 flex flex-wrap gap-2.5">
                    {eventKinds.map((kind) => (
                      <label
                        key={kind}
                        className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-ink"
                      >
                        <input
                          checked={schedule.eventKinds.includes(kind)}
                          type="checkbox"
                          onChange={() => toggleKind(index, kind)}
                        />
                        {kind}
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
            </article>
          ))}

          {error ? (
            <p
              aria-live="polite"
              className="m-0 text-[12px] leading-[1.45] text-danger"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-line px-5 py-4">
          <button
            className="h-9 rounded-[8px] border border-line px-4 text-[13px] font-semibold text-ink"
            type="button"
            onClick={onClose}
          >
            {t("cancel")}
          </button>
          <button
            className="h-9 rounded-[8px] border border-amber bg-amber px-4 text-[13px] font-semibold text-white disabled:opacity-50"
            disabled={busy || !valid}
            type="button"
            onClick={() => void save()}
          >
            {t("save")}
          </button>
        </footer>
      </div>
    </div>
  );
}

// (ADR-111) One control per declared config param. The label/description come
// from the agent `.md` (authored, not i18n); the control type follows
// `param.type`. The value flows back up as the right JS type (boolean / number
// / string) so the PATCH body matches the declared schema.
function ConfigField({
  param,
  value,
  onChange,
  inputClass,
}: {
  param: AgentConfigParam;
  value: unknown;
  onChange: (value: unknown) => void;
  inputClass: string;
}): ReactElement {
  const fieldLabel =
    "font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute";
  const label = param.label ?? param.key;
  const testId = `config-${param.key}`;

  if (param.type === "boolean") {
    return (
      <label className="flex flex-col gap-1">
        <span className="inline-flex items-center gap-2 font-mono text-[12px] text-ink">
          <input
            checked={value === true}
            data-testid={testId}
            type="checkbox"
            onChange={(event) => onChange(event.target.checked)}
          />
          {label}
        </span>
        {param.description ? (
          <span className="text-[11px] text-mute">{param.description}</span>
        ) : null}
      </label>
    );
  }

  return (
    <label className="flex flex-col gap-1.5">
      <span className={fieldLabel}>{label}</span>
      {param.type === "enum" ? (
        <select
          className={inputClass}
          data-testid={testId}
          value={String(value ?? "")}
          onChange={(event) => onChange(event.target.value)}
        >
          {(param.values ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      ) : param.type === "number" ? (
        <input
          className={inputClass}
          data-testid={testId}
          type="number"
          value={value === "" || value === undefined ? "" : String(value)}
          onChange={(event) =>
            onChange(
              event.target.value === "" ? "" : Number(event.target.value),
            )
          }
        />
      ) : (
        <input
          className={inputClass}
          data-testid={testId}
          value={String(value ?? "")}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {param.description ? (
        <span className="text-[11px] text-mute">{param.description}</span>
      ) : null}
    </label>
  );
}
