"use client";

import type {
  AttachedAgentRow,
  AutoApplyMode,
  OnBudgetBreachMode,
} from "@/components/board/panels/agents-attach-panel";
import type { BindingReview } from "@/lib/agents/binding-review";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { AgentTaskParticipation } from "@/lib/tasks/execution-witness-types";
import type { ReactElement } from "react";
import type { EditableSchedule } from "./agents-attach-edit-helpers";

import { useState } from "react";
import { useTranslations } from "next-intl";

import {
  AttachCapabilityControls,
  missingStrictAllowlist,
} from "@/components/board/panels/agents-attach-capability-controls";
import {
  attachmentDeliveryPreview,
  isReportOnlyAttachment,
} from "@/components/board/panels/attachment-delivery-controls";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { agentRouteWhenSchema } from "@/lib/agents/definition";

import { AttachConfigSection } from "./agents-attach-config-section";
import {
  areSchedulesValid,
  buildAttachEditPatchPayload,
  evaluateScheduleRequests,
  parseMaxConcurrentRuns,
  seedConfigValues,
  sendJson,
  toEditable,
} from "./agents-attach-edit-helpers";
import { AttachPermissionsSection } from "./agents-attach-permissions-section";
import { AttachSchedulesSection } from "./agents-attach-schedules-section";
import { AttachTaskParticipationSection } from "./agents-attach-task-participation-section";

export { sendJson } from "./agents-attach-edit-helpers";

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
  const routeWhenInvalid =
    routeWhenOverrideInput.length > 0 &&
    !agentRouteWhenSchema.safeParse(routeWhenOverrideInput).success;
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
  const [invalidCronUids, setInvalidCronUids] = useState<
    Record<string, boolean>
  >({});
  const configSchema = row.agent.configSchema ?? [];
  const [configValues, setConfigValues] = useState<Record<string, unknown>>(
    () => seedConfigValues(row.agent.configSchema, row.config),
  );
  // (ADR-122) Project Brain grants for this link. Read gates memory_recall,
  // write gates memory_retain (separate axis — a read grant never opens write).
  const [canReadBrain, setCanReadBrain] = useState(row.canReadBrain);
  const [canWriteBrain, setCanWriteBrain] = useState(row.canWriteBrain);
  const [memoryEnabled, setMemoryEnabled] = useState(row.memoryEnabled);
  const [memoryWritePolicy, setMemoryWritePolicy] = useState<"auto" | "review">(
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

  const { lengths: requestLengths, errors: requestErrors } =
    evaluateScheduleRequests(schedules);
  const parsedMaxConcurrentRuns = parseMaxConcurrentRuns(
    maxConcurrentRunsInput,
  );

  const flowBacked = Boolean(row.agent.flowRef);
  const reportOnly = isReportOnlyAttachment(row.agent);
  const projectDelivery = row.projectDelivery && {
    ...row.projectDelivery,
    baseBranch:
      branchBase.trim() || rec?.branchBase || row.projectDelivery.mainBranch,
    reportOnly,
    flowBacked,
  };
  const toolAuthorityChanged =
    toolAuthorityTouched &&
    JSON.stringify(toolAuthorityOverride) !==
      JSON.stringify(row.toolAuthorityOverride ?? null);
  const prohibitionAvailable =
    !flowBacked &&
    !toolAuthorityChanged &&
    (row.nativeSubagentProhibitionByRunner?.[runnerOverrideId] ??
      (runnerOverrideId === (row.runnerOverrideId ?? "") &&
        row.nativeSubagentProhibitionAvailable === true));
  const valid =
    (!flowBacked || toolAuthorityOverride === null) &&
    !missingStrictAllowlist(toolAuthorityOverride) &&
    (row.definitionUnavailable ||
      nativeSubagentPolicy !== "forbidden" ||
      prohibitionAvailable) &&
    (reportOnly ||
      deliveryPolicyOverride === null ||
      attachmentDeliveryPreview(projectDelivery, deliveryPolicyOverride) !==
        null) &&
    !routeWhenInvalid &&
    parsedMaxConcurrentRuns !== "invalid" &&
    areSchedulesValid(schedules, invalidCronUids, requestErrors);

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
            ...(!flowBacked
              ? { maxConcurrentRuns: parsedMaxConcurrentRuns }
              : {}),
          },
          (created) => {
            review = created;
          },
          tApiErrors,
        );
        setCreatedAttachment({ agentId: attachAgentId, review });
      }

      const patchBody = buildAttachEditPatchPayload({
        review,
        enabled,
        attachAgentId,
        taskParticipation,
        linkRevision: row.linkRevision,
        flowBacked,
        parsedMaxConcurrentRuns,
        routeWhenTouched,
        routeWhenOverrideInput,
        selectedSkillPinsTouched,
        selectedSkillPins,
        toolAuthorityTouched,
        toolAuthorityOverride,
        nativeSubagentTouched,
        nativeSubagentPolicy,
        deliveryPolicyTouched,
        deliveryPolicyOverride,
        runnerOverrideId,
        branchBase,
        autoApply,
        onBudgetBreach,
        canReadBrain,
        canWriteBrain,
        sharesSession,
        memoryEnabled,
        memoryWritePolicy,
        crossProjectReach,
        hasConfigSchema: configSchema.length > 0,
        configValues,
        schedulesRevision: row.schedulesRevision,
        schedules,
      });

      await sendJson(
        `/api/projects/${encodedSlug}/agents/${encodeURIComponent(row.agent.id)}`,
        "PATCH",
        patchBody,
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

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-4"
      busy={busy}
      closeLabel={tBuilder("modal.closeLabel")}
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          {!valid && !busy ? (
            <p className="m-0 mr-auto text-xs text-danger" role="status">
              {t("saveInvalidHint")}
            </p>
          ) : null}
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
      <AttachTaskParticipationSection
        attachAgentId={attachAgentId}
        autoApply={autoApply}
        branchBase={branchBase}
        busy={busy}
        enabled={enabled}
        flowBacked={flowBacked}
        maxConcurrentRunsInput={maxConcurrentRunsInput}
        parsedMaxConcurrentRuns={parsedMaxConcurrentRuns}
        reportOnly={reportOnly}
        routeWhenInvalid={routeWhenInvalid}
        routeWhenOverrideInput={routeWhenOverrideInput}
        row={row}
        runnerOverrideId={runnerOverrideId}
        runners={runners}
        taskParticipation={taskParticipation}
        onAutoApplyChange={setAutoApply}
        onBranchBaseChange={setBranchBase}
        onBudgetBreach={onBudgetBreach}
        onBudgetBreachChange={setOnBudgetBreach}
        onEnabledChange={setEnabled}
        onMaxConcurrentRunsChange={setMaxConcurrentRunsInput}
        onRouteWhenChange={(nextValue) => {
          setRouteWhenTouched(true);
          setRouteWhenOverrideInput(nextValue);
        }}
        onRunnerOverrideChange={setRunnerOverrideId}
        onTaskParticipationChange={setTaskParticipation}
      />

      <AttachPermissionsSection
        attachAgentId={attachAgentId}
        busy={busy}
        canReadBrain={canReadBrain}
        canWriteBrain={canWriteBrain}
        crossProjectReach={crossProjectReach}
        memoryEnabled={memoryEnabled}
        memoryWritePolicy={memoryWritePolicy}
        reachInert={reachInert}
        sharesSession={sharesSession}
        onCanReadBrainChange={setCanReadBrain}
        onCanWriteBrainChange={setCanWriteBrain}
        onCrossProjectReachChange={setCrossProjectReach}
        onMemoryEnabledChange={setMemoryEnabled}
        onMemoryWritePolicyChange={setMemoryWritePolicy}
      />

      <details
        open
        className="group/section rounded-lg border border-line-soft p-3"
      >
        <summary className="cursor-pointer text-sm font-semibold text-ink">
          {t("capabilityDelivery")}
        </summary>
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
            optionalMcpRefs={row.optionalMcpRefs ?? []}
            projectDelivery={projectDelivery}
            requiredMcpRefs={row.requiredMcpRefs ?? []}
            selectedSkillDrift={row.selectedSkillDrift ?? []}
            selectedSkillPins={selectedSkillPins}
            toolAuthorityChanged={toolAuthorityChanged}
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
        <AttachConfigSection
          busy={busy}
          configSchema={configSchema}
          configValues={configValues}
          onConfigValueChange={(key, value) =>
            setConfigValues((current) => ({ ...current, [key]: value }))
          }
        />
      ) : null}

      <AttachSchedulesSection
        availableFlows={availableFlows}
        busy={busy}
        eventKinds={eventKinds}
        recommended={rec}
        requestErrors={requestErrors}
        requestLengths={requestLengths}
        schedules={schedules}
        onAddSchedule={(schedule) =>
          setSchedules((current) => [...current, schedule])
        }
        onCronDraftInvalidChange={(uid, invalid) =>
          setInvalidCronUids((prev) => {
            if (Boolean(prev[uid]) === invalid) return prev;
            const next = { ...prev };

            if (invalid) {
              next[uid] = true;
            } else {
              delete next[uid];
            }

            return next;
          })
        }
        onPatchSchedule={(index, patch) =>
          setSchedules((current) =>
            current.map((s, i) => (i === index ? { ...s, ...patch } : s)),
          )
        }
        onRemoveSchedule={(index) =>
          setSchedules((current) => current.filter((_, i) => i !== index))
        }
      />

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
