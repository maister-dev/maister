"use client";

import type { FlowRunnerSlotPreview } from "@/lib/acp-runners/flow-preflight";
import type { FlowRunnerDraft } from "@/lib/tasks/launch-schema";
import type {
  LaunchOptions,
  SelectOption,
  VersionChoice,
} from "@/components/board/launch/launch-pure";
import type { BindingFeedbackState } from "@/components/board/launch/use-runner-binding";
import type { ReactElement } from "react";

import { ArrowPathIcon, CheckIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { useTranslations } from "next-intl";

import {
  FIELD_LABEL_CLASS,
  LaunchSelect,
} from "@/components/board/launch/launch-budget-fields";
import { runnerLabel } from "@/components/board/launch/launch-pure";
import { Button } from "@/components/ui/button";

export function LaunchRunnerSection({
  options,
  busy,
  pending,
  scheduleMode,
  previewPending,
  optionsError,
  runnerTargetPending,
  hostOptions,
  automaticDefault,
  executionHostId,
  moreHostCursor,
  loadingHosts,
  flowId,
  flowOptions,
  runnerId,
  runnerOptions,
  runnerSlots,
  flowRunnerDraft,
  packageVersions,
  bindingChoices,
  savingBinding,
  bindingFeedback,
  onExecutionHostChange,
  onLoadMoreHosts,
  onFlowChange,
  onChooseRunnerForLaunch,
  onClearRunnerDraft,
  onBindingChoiceChange,
  onSaveRunnerBinding,
  onCheckRunnerBinding,
}: {
  options: LaunchOptions;
  busy: boolean;
  pending: boolean;
  scheduleMode: boolean;
  previewPending: boolean;
  optionsError: boolean;
  runnerTargetPending: boolean;
  hostOptions: Array<SelectOption<string>>;
  automaticDefault: boolean;
  executionHostId?: string;
  moreHostCursor?: string | null;
  loadingHosts: boolean;
  flowId: string;
  flowOptions: Array<SelectOption<string>>;
  runnerId: string;
  runnerOptions: Array<SelectOption<string>>;
  runnerSlots: FlowRunnerSlotPreview[];
  flowRunnerDraft: FlowRunnerDraft | null;
  packageVersions: Record<string, VersionChoice>;
  bindingChoices: Record<string, string>;
  savingBinding: string | null;
  bindingFeedback: Record<string, BindingFeedbackState>;
  onExecutionHostChange: (value: string) => void;
  onLoadMoreHosts: () => void;
  onFlowChange: (value: string) => void;
  onChooseRunnerForLaunch: (slotKey: string | null, value: string) => void;
  onClearRunnerDraft: () => void;
  onBindingChoiceChange: (key: string, value: string) => void;
  onSaveRunnerBinding: (slot: FlowRunnerSlotPreview, choice: string) => void;
  onCheckRunnerBinding: (slot: FlowRunnerSlotPreview, choice: string) => void;
}): ReactElement {
  const t = useTranslations("launch");
  const tAgent = useTranslations("agentsAttach");

  return (
    <>
      <div className="grid gap-3 md:grid-cols-2">
        {hostOptions.length > 1 && !scheduleMode ? (
          <div className="flex min-w-0 flex-col gap-1">
            <span className={FIELD_LABEL_CLASS}>{t("executionHost")}</span>
            <LaunchSelect
              disabled={busy || pending || savingBinding !== null}
              label={t("executionHost")}
              options={hostOptions}
              value={
                automaticDefault && executionHostId === "anyEligible"
                  ? "default"
                  : (executionHostId ?? "default")
              }
              onChange={onExecutionHostChange}
            />
            {!previewPending && !optionsError && options.selectedHostRunner ? (
              <p className="text-sm text-mute" role="status">
                {options.selectedHostRunner.runnerId ? (
                  <strong className="block break-all">
                    {t("stageDAffectedRunner", {
                      runner: options.selectedHostRunner.runnerId,
                    })}
                  </strong>
                ) : null}
                {t(`stageDWait.${options.selectedHostRunner.readiness}`)}
              </p>
            ) : null}
            {moreHostCursor ? (
              <Button
                disabled={busy || loadingHosts}
                size="sm"
                type="button"
                variant="secondary"
                onClick={onLoadMoreHosts}
              >
                {t("executionHostMore")}
              </Button>
            ) : null}
          </div>
        ) : null}

        {options.assignedAgent ? (
          <div
            className="flex flex-col gap-1 rounded-[8px] border border-line-soft bg-ivory/60 px-3 py-2"
            data-testid="launch-assigned-agent"
          >
            <span className={FIELD_LABEL_CLASS}>{t("assignedAgentTitle")}</span>
            <span className="font-mono text-[12px] font-semibold text-ink">
              {options.assignedAgent.name}
            </span>
            <span className="break-all font-mono text-[10px] text-mute">
              {options.assignedAgent.agentId} ·{" "}
              {t(
                "workspace." + (options.assignedAgent.workspace ?? "worktree"),
              )}
            </span>
            {!options.assignedAgent.eligible &&
            options.assignedAgent.blockers.length > 0 ? (
              <p className="text-xs text-attention" role="alert">
                {tAgent("taskParticipationIneligible", {
                  blockers: options.assignedAgent.blockers
                    .map((reason) => tAgent("blockerReason_" + reason))
                    .join(", "),
                })}{" "}
                <Link
                  className="underline"
                  href={
                    "/projects/" +
                    encodeURIComponent(options.task.projectSlug) +
                    "?tab=agents"
                  }
                >
                  {t("manageAgents")}
                </Link>
              </p>
            ) : null}
            {options.launchability.reason === "launch_target_unavailable" ? (
              <p className="break-all text-xs text-attention" role="alert">
                {t("fixedSourceCorrection", { branch: options.defaultBaseBranch ?? "" })}{" "}
                <Link
                  className="underline"
                  href={`/projects/${encodeURIComponent(options.task.projectSlug)}?tab=agents`}
                >
                  {t("manageAgents")}
                </Link>
              </p>
            ) : null}
            {options.assignedAgent.eligible &&
            options.assignedAgent.continuationSupport === "resume_unsupported" ? (
              <span
                className="text-[11px] leading-snug text-attention"
                data-testid="launch-assigned-agent-resume-unsupported"
              >
                {t("writableResumeUnsupportedNotice")}
              </span>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-1">
            <span className={FIELD_LABEL_CLASS}>
              {t("flow")}
              {flowId !== options.selectedFlowId ? (
                <b className="ml-2 text-attention">{t("override")}</b>
              ) : null}
            </span>
            <LaunchSelect
              disabled={busy || pending || savingBinding !== null}
              label={t("flow")}
              options={flowOptions}
              value={flowId}
              onChange={onFlowChange}
            />
            {options.selectedFlowRevisionId ? (
              <span className="break-all font-mono text-[10px] text-mute">
                {t("selectedFlowRevision", {
                  revision: options.selectedFlowRevisionId,
                })}
              </span>
            ) : null}
          </div>
        )}

        {options.runners.length > 0 ? (
          <div className="flex flex-col gap-1">
            <span className={FIELD_LABEL_CLASS}>
              {t("runnerModel")} · {t("thisLaunch")}
              {runnerId !== (options.selectedRunnerId ?? "") ? (
                <b className="ml-2 text-attention">{t("override")}</b>
              ) : null}
            </span>
            <LaunchSelect
              disabled={
                busy || pending || savingBinding !== null || runnerTargetPending
              }
              label={t("runnerModel")}
              options={runnerOptions}
              value={runnerId}
              onChange={(value) =>
                onChooseRunnerForLaunch(
                  null,
                  value === options.selectedRunnerId ? "" : value,
                )
              }
            />
            <span className="font-mono text-[10px] text-mute">
              {t("pinnedModel", {
                model:
                  options.runners.find((r) => r.id === runnerId)?.pinnedModel
                    .model ?? "-",
              })}
            </span>
          </div>
        ) : null}
      </div>

      {flowRunnerDraft ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span>{t("runnerDraftScope")}</span>
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={onClearRunnerDraft}
          >
            {t("runnerDraftClear")}
          </Button>
        </div>
      ) : null}

      {runnerSlots.length > 0 ? (
        <div
          className="rounded-[8px] border border-line-soft px-3 py-2 text-[12px]"
          data-testid="launch-runner-slots"
        >
          <p className="font-semibold">{t("flowRunners")}</p>
          <p className="mt-1 text-mute">
            {t(
              options.canConfigureRunnerBindings
                ? "runnerBindingScope"
                : "runnerBindingAdminNeeded",
              {
                project: options.task.projectSlug,
                revision: options.enabledFlowRevisionId?.slice(0, 12) ?? "—",
              },
            )}
          </p>
          <ul className="mt-2 divide-y divide-line-soft">
            {runnerSlots.map((slot) => {
              const bindingKey = `${options.selectedFlowRevisionId}:${slot.slotKey}`;
              const choice =
                bindingChoices[bindingKey] ?? slot.mappedRunnerId ?? "";
              const rowFeedback = bindingFeedback[bindingKey];

              return (
                <li
                  key={slot.slotKey}
                  className={clsx(
                    "py-3 first:pt-1 last:pb-1",
                    slot.errorCode ? "text-danger" : "text-mute",
                  )}
                >
                  {slot.errorCode
                    ? t("runnerSlotUnresolved", { role: slot.label })
                    : t("runnerSlotResolved", {
                        role: slot.label,
                        runner: slot.runnerId ?? "",
                      })}
                  <p className="mt-1 text-mute">
                    {slot.mappedRunnerId
                      ? t("runnerBindingExplicit", {
                          runner: slot.mappedRunnerId,
                        })
                      : t("runnerBindingAutomatic")}
                  </p>
                  {options.canConfigureRunnerBindings &&
                  slot.slotKey !==
                    `session:${options.primarySessionName ?? "default"}` ? (
                    <LaunchSelect
                      disabled={
                        busy ||
                        pending ||
                        savingBinding !== null ||
                        runnerTargetPending
                      }
                      label={t("runnerDraftSlot", { role: slot.label })}
                      options={[
                        { id: "", label: t("runnerDraftInherit") },
                        ...runnerOptions.filter((option) => option.id !== ""),
                      ]}
                      value={flowRunnerDraft?.slots?.[slot.slotKey] ?? ""}
                      onChange={(value) =>
                        onChooseRunnerForLaunch(slot.slotKey, value)
                      }
                    />
                  ) : null}
                  {options.canConfigureRunnerBindings &&
                  options.selectedFlowRevisionId &&
                  options.selectedFlowRevisionId ===
                    (options.enabledFlowRevisionId ??
                      options.selectedFlowRevisionId) &&
                  !Object.values(packageVersions).includes("try_once") ? (
                    <div className="mt-2 flex flex-wrap items-end gap-2">
                      <div className="flex min-w-0 flex-1 flex-col gap-1">
                        <span>
                          {t("runnerBindingRunner", { role: slot.label })}
                        </span>
                        <LaunchSelect
                          disabled={
                            busy ||
                            pending ||
                            savingBinding !== null ||
                            previewPending ||
                            optionsError
                          }
                          label={t("runnerBindingRunner", { role: slot.label })}
                          options={[
                            { id: "", label: t("runnerBindingClear") },
                            ...options.runners
                              .filter(
                                (runner) =>
                                  runner.enabled &&
                                  (Boolean(options.placementV2) ||
                                    runner.readinessStatus === "Ready"),
                              )
                              .map((runner) => ({
                                id: runner.id,
                                label: runnerLabel(runner),
                              })),
                          ]}
                          value={choice}
                          onChange={(value) =>
                            onBindingChoiceChange(bindingKey, value)
                          }
                        />
                      </div>
                      <Button
                        aria-label={t("runnerBindingSaveRole", {
                          role: slot.label,
                        })}
                        isDisabled={
                          busy ||
                          pending ||
                          savingBinding !== null ||
                          rowFeedback === "unknown" ||
                          choice === (slot.mappedRunnerId ?? "")
                        }
                        size="sm"
                        type="button"
                        variant="secondary"
                        onClick={() => onSaveRunnerBinding(slot, choice)}
                      >
                        {t("runnerBindingSave")}
                      </Button>
                    </div>
                  ) : null}
                  {savingBinding === bindingKey ? (
                    <p
                      className="mt-1.5 flex items-center gap-1.5 text-mute"
                      role="status"
                    >
                      <ArrowPathIcon
                        aria-hidden="true"
                        className="size-3 animate-spin motion-reduce:animate-none"
                      />
                      {t("runnerBindingSaving")}
                    </p>
                  ) : null}
                  {rowFeedback === "saved" ? (
                    <p
                      className="mt-1.5 flex items-center gap-1.5 text-mute"
                      role="status"
                    >
                      <CheckIcon
                        aria-hidden="true"
                        className="size-3 text-accent-4"
                      />
                      {t("runnerBindingSaved")}
                    </p>
                  ) : null}
                  {rowFeedback === "failed" || rowFeedback === "unknown" ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <p className="flex-1 text-danger" role="alert">
                        {t(
                          rowFeedback === "unknown"
                            ? "runnerBindingSaveUnknown"
                            : "runnerBindingSaveFailed",
                        )}
                      </p>
                      <Button
                        aria-label={t(
                          rowFeedback === "unknown"
                            ? "runnerBindingCheckRole"
                            : "runnerBindingRetryRole",
                          { role: slot.label },
                        )}
                        isDisabled={
                          busy ||
                          pending ||
                          savingBinding !== null ||
                          previewPending ||
                          optionsError
                        }
                        size="sm"
                        type="button"
                        variant="secondary"
                        onClick={() =>
                          rowFeedback === "unknown"
                            ? onCheckRunnerBinding(slot, choice)
                            : onSaveRunnerBinding(slot, choice)
                        }
                      >
                        <ArrowPathIcon aria-hidden="true" className="size-3" />
                        {t(
                          rowFeedback === "unknown"
                            ? "runnerBindingCheck"
                            : "runnerBindingRetry",
                        )}
                      </Button>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {runnerSlots.some((slot) => slot.errorCode) ? (
            <a
              className="mt-2 inline-block underline"
              href={`/projects/${encodeURIComponent(options.task.projectSlug)}?tab=settings`}
            >
              {t("configureRunnerBindings")}
            </a>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
