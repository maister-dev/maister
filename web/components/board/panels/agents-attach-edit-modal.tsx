"use client";

import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { BindingReview } from "@/lib/agents/binding-review";
import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { ReactElement } from "react";
import type {
  AttachScheduleView,
  AttachedAgentRow,
  AutoApplyMode,
  ExecutionPolicyOverrideView,
  OnBudgetBreachMode,
} from "@/components/board/panels/agents-attach-panel";
import {
  AGENT_ROUTE_WHEN_MAX_CHARS,
  agentRouteWhenSchema,
  resolveEffectiveRouteWhen,
  type AgentConfigParam,
} from "@/lib/agents/definition";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { attachmentDeliveryPreview, isReportOnlyAttachment } from "@/components/board/panels/attachment-delivery-controls";
import { AttachCapabilityControls, missingStrictAllowlist } from "@/components/board/panels/agents-attach-capability-controls";
import { CronScheduleBuilder } from "@/components/schedules/cron-schedule-builder";
import { EventTriggerPicker } from "@/components/schedules/event-trigger-picker";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { TextareaField } from "@/components/ui/text-field";
import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { Button } from "@/components/ui/button";
import { normalizeAgentEventFilters } from "@/lib/agents/event-match";
import {
  normalizeScheduledRequest,
  SCHEDULED_REQUEST_MAX_CODE_POINTS,
} from "@/lib/agents/scheduled-request";
import { readApiError } from "@/lib/api-error";
import { MaisterError } from "@/lib/errors-core";
import { previewCronSchedule } from "@/lib/run-schedules/cron-builder";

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
  onCreated?: (review: BindingReview) => void,
  tApiErrors?: Parameters<typeof readApiError>[1],
): Promise<void> {
  const res = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  if (!res.ok) {
    if (tApiErrors) {
      throw new Error(await readApiError(res, tApiErrors));
    }

    const payload = (await res.json().catch(() => null)) as {
      message?: string;
    } | null;

    throw new Error(payload?.message ?? `HTTP ${res.status}`);
  }
  if (onCreated) onCreated((await res.json()).review);
}

let nextScheduleDraftUid = 0;

function allocateScheduleDraftUid(): string {
  nextScheduleDraftUid += 1;

  return `sched-draft-${nextScheduleDraftUid}`;
}

type EditableSchedule = {
  uid: string;
  id?: string;
  triggerType: "cron" | "event" | "mention";
  cronExpr: string;
  timezone: string;
  eventKinds: string[];
  eventFilters?: AgentEventMatchFilters;
  requestAtLaunch: string;
  reviewForAssignments: boolean;
  shareEventContext: boolean;
  enabled: boolean;
};

function toEditable(s: AttachScheduleView): EditableSchedule {
  return {
    uid: s.id ?? allocateScheduleDraftUid(),
    id: s.id,
    triggerType: s.triggerType,
    cronExpr: s.cronExpr ?? "",
    timezone: s.timezone ?? "UTC",
    eventKinds: s.eventKinds ?? [],
    ...(s.eventFilters ? { eventFilters: s.eventFilters } : {}),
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
  availableFlows = [],
  attachAgentId,
  onClose,
  onSaved,
}: {
  slug: string;
  row: AttachedAgentRow;
  runners: Array<{ id: string; label: string }>;
  eventKinds: string[];
  availableFlows?: Array<{ id: string; label: string }>;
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
  const tBuilder = useTranslations("scheduleBuilder");
  const tApiErrors = useTranslations("apiErrors");
  const rec = row.agent.recommended;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdAttachment, setCreatedAttachment] = useState<{
    agentId: string;
    review?: BindingReview;
  } | null>(null);
  const [enabled, setEnabled] = useState(row.enabled);
  const [taskParticipation, setTaskParticipation] =
    useState<AgentTaskParticipation>(row.taskParticipation ?? "off");
  const [maxConcurrentRunsInput, setMaxConcurrentRunsInput] = useState(
    row.maxConcurrentRuns != null ? String(row.maxConcurrentRuns) : "",
  );
  const [routeWhenOverrideInput, setRouteWhenOverrideInput] = useState(
    row.routeWhenOverride ?? "",
  );
  const [routeWhenTouched, setRouteWhenTouched] = useState(false);
  const trimmedRouteWhen = routeWhenOverrideInput.trim();
  const routeWhenInvalid =
    routeWhenOverrideInput.length > 0 &&
    !agentRouteWhenSchema.safeParse(routeWhenOverrideInput).success;
  const effectiveRoutePreview = resolveEffectiveRouteWhen({
    definitionRouteWhen: row.definitionRouteWhen ?? null,
    linkRouteWhenOverride:
      trimmedRouteWhen.length > 0 ? routeWhenOverrideInput : null,
  });
  const packagePinLabel = row.packageVersionLabel
    ? `${row.agent.packageName}@${row.packageVersionLabel}`
    : row.agent.packageName;
  const canParticipateInTasks = row.taskAssignment?.canParticipate ?? true;
  const participationBlockers = row.taskAssignment?.blockers ?? [];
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
  const [selectedSkillPins, setSelectedSkillPins] = useState<
    AgentSelectedSkillPin[] | null
  >(row.selectedSkillPins ?? null);
  const [selectedSkillPinsTouched, setSelectedSkillPinsTouched] =
    useState(false);
  const [toolAuthorityOverride, setToolAuthorityOverride] =
    useState<AgentToolAuthorityOverride | null>(
      row.toolAuthorityOverride ?? null,
    );
  const [toolAuthorityTouched, setToolAuthorityTouched] = useState(false);
  const [nativeSubagentPolicy, setNativeSubagentPolicy] =
    useState<NativeSubagentPolicy>(row.nativeSubagentPolicy ?? "inherited");
  const [nativeSubagentTouched, setNativeSubagentTouched] = useState(false);
  const [deliveryPolicyOverride, setDeliveryPolicyOverride] =
    useState<DeliveryPolicyOverride | null>(row.deliveryPolicyOverride ?? null);
  const [deliveryPolicyTouched, setDeliveryPolicyTouched] = useState(false);
  const sharesSession = row.agent.mode === "subagent";
  const reachInert = !enabled;

  function setConfigValue(key: string, value: unknown): void {
    setConfigValues((current) => ({ ...current, [key]: value }));
  }

  function patchSchedule(
    index: number,
    patch: Partial<EditableSchedule>,
  ): void {
    setSchedules((current) =>
      current.map((s, i) => (i === index ? { ...s, ...patch } : s)),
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
  const [invalidCronUids, setInvalidCronUids] = useState<
    Record<string, boolean>
  >({});

  const maxConcurrentRunsTrimmed = maxConcurrentRunsInput.trim();
  const parsedMaxConcurrentRuns: number | null | "invalid" =
    maxConcurrentRunsTrimmed === ""
      ? null
      : /^[1-9][0-9]*$/.test(maxConcurrentRunsTrimmed) &&
          Number(maxConcurrentRunsTrimmed) <= 2_147_483_647
        ? Number(maxConcurrentRunsTrimmed)
        : "invalid";

  const flowBacked = Boolean(row.agent.flowRef);
  const reportOnly = isReportOnlyAttachment(row.agent);
  const projectDelivery = row.projectDelivery && {
    ...row.projectDelivery,
    baseBranch: branchBase.trim() || rec?.branchBase || row.projectDelivery.mainBranch,
    reportOnly,
    flowBacked,
  };
  const toolAuthorityChanged =
    toolAuthorityTouched &&
    JSON.stringify(toolAuthorityOverride) !== JSON.stringify(row.toolAuthorityOverride ?? null);
  const prohibitionAvailable = !flowBacked && !toolAuthorityChanged && (
    row.nativeSubagentProhibitionByRunner?.[runnerOverrideId] ??
    (runnerOverrideId === (row.runnerOverrideId ?? "") && row.nativeSubagentProhibitionAvailable === true)
  );
  const valid =
    (!flowBacked || toolAuthorityOverride === null) &&
    !missingStrictAllowlist(toolAuthorityOverride) &&
    (row.definitionUnavailable || nativeSubagentPolicy !== "forbidden" || prohibitionAvailable) &&
    (reportOnly || deliveryPolicyOverride === null ||
      attachmentDeliveryPreview(projectDelivery, deliveryPolicyOverride) !==
        null) &&
    !routeWhenInvalid &&
    parsedMaxConcurrentRuns !== "invalid" &&
    requestErrors.every((error) => error === null) &&
    schedules.every((s) => {
      if (s.triggerType === "mention") return true;

      if (s.triggerType === "cron") {
        if (invalidCronUids[s.uid]) return false;
        if (s.cronExpr.trim() === "" || s.timezone.trim() === "") return false;

        return previewCronSchedule(s.cronExpr, s.timezone, { count: 1 }).ok;
      }

      return s.eventKinds.length > 0;
    });

  function handleClose(): void {
    if (busy) return;
    if (createdAttachment !== null) {
      onSaved();
    }
    onClose();
  }

  async function save(): Promise<void> {
    if (busy || !valid) return;
    setBusy(true);
    setError(null);
    try {
      const alreadyCreated =
        attachAgentId !== undefined &&
        createdAttachment?.agentId === attachAgentId;
      let review = alreadyCreated ? createdAttachment.review : row.review;
      const encodedSlug = encodeURIComponent(slug);

      if (attachAgentId && !alreadyCreated) {
        await sendJson(
          `/api/projects/${encodedSlug}/agents`,
          "POST",
          {
            agentId: attachAgentId,
            review,
            enabled: false,
            runnerOverrideId: runnerOverrideId === "" ? null : runnerOverrideId,
            ...(!flowBacked ? { maxConcurrentRuns: parsedMaxConcurrentRuns } : {}),
          },
          (created) => {
            review = created;
          },
          tApiErrors,
        );
        setCreatedAttachment({ agentId: attachAgentId, review });
      }

      const policyOverride: ExecutionPolicyOverrideView | null =
        autoApply === "" && onBudgetBreach === ""
          ? null
          : {
              ...(autoApply !== "" ? { autoApply } : {}),
              ...(onBudgetBreach !== "" ? { onBudgetBreach } : {}),
            };

      await sendJson(
        `/api/projects/${encodedSlug}/agents/${row.agent.id}`,
        "PATCH",
        {
          review,
          enabled,
          ...(attachAgentId
            ? {}
            : {
                taskParticipation,
                ...(row.linkRevision !== undefined
                  ? { expectedLinkRevision: row.linkRevision }
                  : {}),
              }),
          ...(!flowBacked ? { maxConcurrentRuns: parsedMaxConcurrentRuns } : {}),
          ...(routeWhenTouched
            ? {
                routeWhenOverride:
                  routeWhenOverrideInput.length === 0
                    ? null
                    : routeWhenOverrideInput,
              }
            : {}),
          ...(selectedSkillPinsTouched ? { selectedSkillPins } : {}),
          ...(toolAuthorityTouched ? { toolAuthorityOverride } : {}),
          ...(nativeSubagentTouched ? { nativeSubagentPolicy } : {}),
          ...(deliveryPolicyTouched ? { deliveryPolicyOverride } : {}),
          runnerOverrideId: runnerOverrideId === "" ? null : runnerOverrideId,
          branchBase: branchBase.trim() === "" ? null : branchBase.trim(),
          executionPolicyOverride: policyOverride,
          // (ADR-122) Fold the Brain grants into the SAME aggregating PATCH.
          canReadBrain,
          canWriteBrain,
          // (ADR-152) Memory is edit-only: omit on initial attach so the
          // server-side `attachAgent` package `memory: true` default survives
          // and subagent mode is respected.
          ...(attachAgentId || sharesSession
            ? {}
            : { memoryEnabled, memoryWritePolicy }),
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

            const normalizedFilters =
              s.triggerType === "event"
                ? normalizeAgentEventFilters(s.eventFilters)
                : undefined;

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
                  ...(normalizedFilters
                    ? { eventFilters: normalizedFilters }
                    : {}),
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
        },
        undefined,
        tApiErrors,
      );
      scheduleUiDebug("attach-edit-modal", "saveOk", {
        slug,
        agentId: row.agent.id,
        scheduleCount: schedules.length,
        valid,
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
      scheduleUiDebug("attach-edit-modal", "saveFailed", {
        slug,
        agentId: row.agent.id,
        scheduleCount: schedules.length,
        valid,
      });
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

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
    <ModalSurface
      isOpen
      bodyClassName="space-y-4"
      busy={busy}
      closeLabel={tBuilder("modal.closeLabel")}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={handleClose}
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={busy || !valid}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void save()}
          >
            {t("save")}
          </Button>
        </div>
      }
      size="xl"
      subtitle={row.agent.id}
      title={attachAgentId ? t("attachTitle") : t("editTitle")}
      titleId="attach-edit-title"
      onClose={handleClose}
    >
      <details open className="group/section rounded-lg border border-line-soft p-3">
        <summary className="cursor-pointer text-sm font-semibold text-ink">{t("generalRouting")}</summary>
        <div className="mt-3 space-y-4">
          <CheckboxField
            disabled={busy}
            isSelected={enabled}
            onChange={(nextValue) => setEnabled(nextValue)}
          >
            {t("linkEnabled")}
          </CheckboxField>
          {!attachAgentId ? (
            <div
              className="flex flex-col gap-1"
              data-testid="agent-task-participation-control"
            >
              <SelectField
                disabled={
                  busy || (!canParticipateInTasks && taskParticipation === "off")
                }
                label={t("taskParticipationLabel")}
                options={[
                  { value: "off", label: t("taskParticipationOff") },
                  {
                    value: "manual",
                    label: t("taskParticipationManual"),
                    disabled: !canParticipateInTasks || !enabled,
                  },
                  {
                    value: "automatic",
                    label: t("taskParticipationAutomatic"),
                    disabled: !canParticipateInTasks || !enabled,
                  },
                ]}
                size="sm"
                value={taskParticipation}
                onChange={(nextValue) =>
                  setTaskParticipation(nextValue as AgentTaskParticipation)
                }
              />
              {taskParticipation === "automatic" ? (
                <p className="m-0 font-mono text-[11px] text-mute">
                  {t("taskParticipationAutomaticHint")}
                </p>
              ) : null}
              {!enabled && canParticipateInTasks ? (
                <p
                  className="m-0 font-mono text-[11px] text-attention"
                  data-testid="agent-task-participation-inert"
                >
                  {t("taskParticipationDisabledHint")}
                </p>
              ) : null}
              {!canParticipateInTasks && participationBlockers.length > 0 ? (
                <p className="m-0 font-mono text-[11px] text-mute">
                  {t("taskParticipationIneligible", {
                    blockers: participationBlockers
                      .map((blocker) => t(`blockerReason_${blocker}`))
                      .join(", "),
                  })}
                </p>
              ) : null}
            </div>
          ) : null}
          {!attachAgentId ? (
            <div
              className="flex flex-col gap-1.5"
              data-testid="agent-route-when-override-control"
            >
              <TextareaField
                disabled={busy}
                errorMessage={routeWhenInvalid ? t("routeWhenInvalid") : undefined}
                isInvalid={routeWhenInvalid}
                label={t("routeWhenLabel")}
                maxLength={AGENT_ROUTE_WHEN_MAX_CHARS}
                placeholder={row.definitionRouteWhen ?? t("routeWhenPlaceholder")}
                size="sm"
                testId="agent-route-when-override-input"
                value={routeWhenOverrideInput}
                onChange={(nextValue) => {
                  setRouteWhenTouched(true);
                  setRouteWhenOverrideInput(nextValue);
                }}
              />
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-mute">
                <span data-testid="agent-route-when-source">
                  {effectiveRoutePreview.source === "project_override"
                    ? t("routeWhenSourceOverride", { pin: packagePinLabel })
                    : effectiveRoutePreview.source === "definition"
                      ? t("routeWhenSourceDefinition", { pin: packagePinLabel })
                      : t("routeWhenSourceNone", { pin: packagePinLabel })}
                </span>
                {routeWhenOverrideInput.length > 0 ? (
                  <Button
                    data-testid="agent-route-when-restore-btn"
                    disabled={busy}
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setRouteWhenTouched(true);
                      setRouteWhenOverrideInput("");
                    }}
                  >
                    {t("routeWhenRestore")}
                  </Button>
                ) : null}
              </div>
              <p className="m-0 text-[11px] text-mute">{t("routeWhenHint")}</p>
            </div>
          ) : null}
          {flowBacked ? (
            <p className="m-0 text-xs text-mute">{t("flowPoolHint")}</p>
          ) : (
            <div
              className="flex flex-col gap-1"
              data-testid="agent-max-concurrent-runs-control"
            >
              <TextField
                disabled={busy}
                errorMessage={
                  parsedMaxConcurrentRuns === "invalid"
                    ? t("maxConcurrentRunsInvalid")
                    : undefined
                }
                inputMode="numeric"
                isInvalid={parsedMaxConcurrentRuns === "invalid"}
                label={t("maxConcurrentRunsLabel")}
                placeholder={t("maxConcurrentRunsPlaceholder")}
                size="sm"
                value={maxConcurrentRunsInput}
                onChange={(nextValue) => setMaxConcurrentRunsInput(nextValue)}
              />
              <p className="m-0 text-[11px] text-mute">
                {t("maxConcurrentRunsHint")}
              </p>
            </div>
          )}
          <SelectField
            disabled={busy}
            label={t("runnerOverride")}
            testId="agent-runner-override"
            options={[
              { value: "", label: t("runnerNone") },
              ...runners.map((runner) => ({
                value: runner.id,
                label: runner.label,
              })),
            ]}
            size="sm"
            value={runnerOverrideId}
            onChange={(nextValue) => setRunnerOverrideId(nextValue)}
          />
          {(!reportOnly || (row.agent.workspace === "repo_read" && !row.agent.workspaceRef)) ? (
            <TextField
              disabled={busy}
              label={t("branchBase")}
              placeholder={rec?.branchBase ?? t("branchBaseInherit")}
              size="sm"
              testId="agent-branch-base"
              value={branchBase}
              onChange={(nextValue) => setBranchBase(nextValue)}
            />
          ) : null}
          <SelectField
            disabled={busy}
            label={t("autoApply")}
            options={[
              { value: "", label: autoApplyInheritLabel },
              { value: "off", label: t("autoApplyOff") },
              { value: "permissions", label: t("autoApplyPermissions") },
              { value: "full", label: t("autoApplyFull") },
            ]}
            size="sm"
            value={autoApply}
            onChange={(nextValue) => setAutoApply(nextValue as "" | AutoApplyMode)}
          />
          <SelectField
            disabled={busy}
            label={t("onBudgetBreach")}
            options={[
              { value: "", label: budgetInheritLabel },
              { value: "escalate", label: t("budgetEscalate") },
              { value: "terminate", label: t("budgetTerminate") },
              {
                value: "terminate_restorable",
                label: t("budgetTerminateRestorable"),
              },
            ]}
            size="sm"
            value={onBudgetBreach}
            onChange={(nextValue) =>
              setOnBudgetBreach(nextValue as "" | OnBudgetBreachMode)
            }
          />
        </div>
      </details>

      <details open className="group/section rounded-lg border border-line-soft p-3">
        <summary className="cursor-pointer text-sm font-semibold text-ink">{t("accessGrants")}</summary>
        <div className="mt-3 space-y-4">
          <section className="flex flex-col gap-2" data-testid="brain-section">
            <span className={fieldLabel}>{t("brainSection")}</span>
            <CheckboxField
              disabled={busy}
              isSelected={canReadBrain}
              testId="brain-read"
              onChange={(nextValue) => setCanReadBrain(nextValue)}
            >
              {t("brainRead")}
            </CheckboxField>
            <CheckboxField
              disabled={busy}
              isSelected={canWriteBrain}
              testId="brain-write"
              onChange={(nextValue) => setCanWriteBrain(nextValue)}
            >
              {t("brainWrite")}
            </CheckboxField>
            {!attachAgentId ? (
              <>
                <CheckboxField
                  disabled={busy || sharesSession}
                  isSelected={memoryEnabled && !sharesSession}
                  testId="memory-enabled"
                  onChange={(nextValue) => setMemoryEnabled(nextValue)}
                >
                  {t("memoryToggle")}
                </CheckboxField>
                {memoryEnabled && !sharesSession ? (
                  <CheckboxField
                    disabled={busy}
                    isSelected={memoryWritePolicy === "review"}
                    onChange={(nextValue) =>
                      setMemoryWritePolicy(nextValue ? "review" : "auto")
                    }
                  >
                    {t("reviewMemoryWrites")}
                  </CheckboxField>
                ) : null}
                {sharesSession ? (
                  <p className="m-0 font-mono text-[11px] text-mute">
                    {t("memorySharedSession")}
                  </p>
                ) : null}
              </>
            ) : null}
          </section>

          {/* (ADR-156) Cross-project reach — a security grant, so the copy names
                  the whole admitted set AND what it never admits. */}
          <section
            className="flex flex-col gap-2"
            data-testid="cross-project-section"
          >
            <span className={fieldLabel}>{t("crossProjectSection")}</span>
            <CheckboxField
              disabled={busy || reachInert}
              isSelected={crossProjectReach}
              testId="cross-project-reach"
              onChange={(nextValue) => setCrossProjectReach(nextValue)}
            >
              {t("crossProjectToggle")}
            </CheckboxField>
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
                <span className="text-attention">
                  <span aria-hidden="true">⚠</span> {t("crossProjectInert")}
                </span>
              ) : crossProjectReach ? (
                <span className="text-good">
                  <span aria-hidden="true">✓</span> {t("crossProjectActive")}
                </span>
              ) : null}
            </p>
          </section>
        </div>
      </details>

      <details open className="group/section rounded-lg border border-line-soft p-3">
        <summary className="cursor-pointer text-sm font-semibold text-ink">{t("capabilityDelivery")}</summary>
        <div className="mt-3 space-y-4">
          <AttachCapabilityControls
            availableSkills={row.availableSkills ?? []}
            busy={busy}
            definitionUnavailable={row.definitionUnavailable}
            deliveryPolicyOverride={deliveryPolicyOverride}
            flowBacked={flowBacked}
            inheritedSkillPins={row.inheritedSkillPins ?? []}
            nativeSubagentPolicy={nativeSubagentPolicy}
            nativeSubagentProhibitionAvailable={prohibitionAvailable}
            toolAuthorityChanged={toolAuthorityChanged}
            optionalMcpRefs={row.optionalMcpRefs ?? []}
            projectDelivery={projectDelivery}
            requiredMcpRefs={row.requiredMcpRefs ?? []}
            selectedSkillDrift={row.selectedSkillDrift ?? []}
            selectedSkillPins={selectedSkillPins}
            toolAuthorityOverride={toolAuthorityOverride}
            onDeliveryPolicyOverrideChange={(next) => {
              setDeliveryPolicyTouched(true);
              setDeliveryPolicyOverride(next);
            }}
            onNativeSubagentPolicyChange={(next) => {
              setNativeSubagentTouched(true);
              setNativeSubagentPolicy(next);
            }}
            onSelectedSkillPinsChange={(next) => {
              setSelectedSkillPinsTouched(true);
              setSelectedSkillPins(next);
            }}
            onToolAuthorityOverrideChange={(next) => {
              setToolAuthorityTouched(true);
              setToolAuthorityOverride(next);
            }}
          />
        </div>
      </details>

      {configSchema.length > 0 ? (
        <section className="flex flex-col gap-2.5" data-testid="config-section">
          <span className={fieldLabel}>{t("configuration")}</span>
          {configSchema.map((param) => (
            <ConfigField
              key={param.key}
              disabled={busy}
              param={param}
              value={configValues[param.key]}
              onChange={(value) => setConfigValue(param.key, value)}
            />
          ))}
        </section>
      ) : null}

      <details open className="group/section rounded-lg border border-line-soft p-3">
        <summary className="cursor-pointer text-sm font-semibold text-ink">{t("schedules")}</summary>
        <div className="mt-3 space-y-4">
          <div className="flex items-center justify-end">
            <div className="flex gap-2">
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() =>
                  setSchedules((current) => [
                    ...current,
                    {
                      uid: allocateScheduleDraftUid(),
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
              </Button>
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() =>
                  setSchedules((current) => [
                    ...current,
                    {
                      uid: allocateScheduleDraftUid(),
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
              </Button>
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() =>
                  setSchedules((current) => [
                    ...current,
                    {
                      uid: allocateScheduleDraftUid(),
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
                      patchSchedule(index, { enabled: nextValue })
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
                    onClick={() =>
                      setSchedules((current) =>
                        current.filter((_, i) => i !== index),
                      )
                    }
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
                      patchSchedule(index, {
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
                          patchSchedule(index, {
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
                    recommendedCron={rec?.cron ?? null}
                    timezone={schedule.timezone}
                    variant="compact"
                    onCronChange={(nextValue) =>
                      patchSchedule(index, { cronExpr: nextValue })
                    }
                    onDraftInvalidChange={(invalid) =>
                      setInvalidCronUids((prev) => {
                        if (Boolean(prev[schedule.uid]) === invalid) return prev;
                        const next = { ...prev };

                        if (invalid) {
                          next[schedule.uid] = true;
                        } else {
                          delete next[schedule.uid];
                        }

                        return next;
                      })
                    }
                    onTimezoneChange={(nextValue) =>
                      patchSchedule(index, { timezone: nextValue })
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
                        patchSchedule(index, { requestAtLaunch })
                      }
                    />
                    <span className="text-xs text-mute">
                      {requestLengths[index]} / {SCHEDULED_REQUEST_MAX_CODE_POINTS}
                    </span>
                  </div>
                </div>
              ) : (
                <EventTriggerPicker
                  allowedKinds={
                    eventKinds as readonly import("@/lib/domain-events/taxonomy").DomainEventKind[]
                  }
                  availableFlows={availableFlows}
                  disabled={busy}
                  filters={schedule.eventFilters}
                  recommendedEvents={rec?.events ?? null}
                  recommendedFilters={rec?.eventFilters ?? null}
                  selectedEvents={schedule.eventKinds}
                  onEventsChange={(kinds) =>
                    patchSchedule(index, { eventKinds: kinds })
                  }
                  onFiltersChange={(filters) =>
                    patchSchedule(index, { eventFilters: filters })
                  }
                />
              )}
            </article>
          ))}
        </div>
      </details>

      {createdAttachment && error ? (
        <p
          className="m-0 rounded-md border border-attention/50 bg-attention-soft px-2.5 py-2 text-[11.5px] leading-[1.45] text-attention"
          data-testid="attach-partial-failure-hint"
          role="status"
        >
          {t("attachPartialFailureHint")}
        </p>
      ) : null}

      {error ? (
        <p
          aria-live="polite"
          className="m-0 text-[12px] leading-[1.45] text-danger"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </ModalSurface>
  );
}

// (ADR-111) One control per declared config param. The label/description come
// from the agent `.md` (authored, not i18n); the control type follows
// `param.type`. The value flows back up as the right JS type (boolean / number
// / string) so the PATCH body matches the declared schema.
function ConfigField({
  param,
  value,
  disabled,
  onChange,
}: {
  param: AgentConfigParam;
  value: unknown;
  disabled?: boolean;
  onChange: (value: unknown) => void;
}): ReactElement {
  const label = param.label ?? param.key;
  const testId = `config-${param.key}`;

  if (param.type === "boolean") {
    return (
      <div className="flex flex-col gap-1">
        <CheckboxField
          aria-describedby={
            param.description ? `${testId}-description` : undefined
          }
          disabled={disabled}
          isSelected={value === true}
          testId={testId}
          onChange={onChange}
        >
          {label}
        </CheckboxField>
        {param.description ? (
          <span className="text-[11px] text-mute" id={`${testId}-description`}>
            {param.description}
          </span>
        ) : null}
      </div>
    );
  }

  if (param.type === "enum") {
    return (
      <div className="flex flex-col gap-1">
        <SelectField
          aria-describedby={
            param.description ? `${testId}-description` : undefined
          }
          disabled={disabled}
          label={label}
          options={(param.values ?? []).map((option) => ({
            value: option,
            label: option,
          }))}
          testId={testId}
          value={String(value ?? "")}
          onChange={onChange}
        />
        {param.description ? (
          <span className="text-[11px] text-mute" id={`${testId}-description`}>
            {param.description}
          </span>
        ) : null}
      </div>
    );
  }

  const numeric = param.type === "number";

  return (
    <TextField
      description={param.description}
      disabled={disabled}
      label={label}
      testId={testId}
      type={numeric ? "number" : "text"}
      value={String(value ?? "")}
      onChange={(next) =>
        onChange(numeric && next !== "" ? Number(next) : next)
      }
    />
  );
}
