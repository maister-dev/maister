"use client";

import type { LaunchOptions } from "@/components/scratch/launcher/scratch-launcher-types";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";
import type { ReactElement } from "react";

import { LockClosedIcon, UsersIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import { useId } from "react";

import {
  BranchIcon,
  CapabilityIcon,
  MachineIcon,
  PaperclipIcon,
  ProjectIcon,
} from "@/components/scratch/launcher/scratch-launcher-icons";
import {
  commandBand,
  contextPill,
} from "@/components/scratch/launcher/scratch-launcher-types";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { SCRATCH_VISIBILITIES } from "@/lib/scratch-runs/visibility-contract";

export function ScratchWorkspaceHeader({
  workspaceName,
  onWorkspaceNameChange,
  branchName,
  onBranchNameChange,
  hasSelectedProject,
  visibility,
  onVisibilityChange,
  linkedTaskId,
  pending,
}: {
  workspaceName: string;
  onWorkspaceNameChange: (value: string) => void;
  branchName: string;
  onBranchNameChange: (value: string) => void;
  hasSelectedProject: boolean;
  visibility: ScratchVisibility;
  onVisibilityChange: (visibility: ScratchVisibility) => void;
  linkedTaskId?: string;
  pending: boolean;
}): ReactElement {
  const t = useTranslations("scratch");
  const visibilityHintId = useId();

  return (
    <>
      <div
        className={clsx(
          commandBand,
          "flex flex-col gap-3 p-4 pb-3 md:flex-row md:items-center",
        )}
      >
        <TextField
          aria-label={t("workspaceName")}
          isDisabled={pending}
          placeholder={t("workspaceNamePlaceholder")}
          size="sm"
          value={workspaceName}
          onChange={onWorkspaceNameChange}
        />
        <TextField
          aria-label={t("branchName")}
          isDisabled={pending || visibility === "private"}
          placeholder={
            visibility === "private"
              ? t("privateBranchName")
              : hasSelectedProject
                ? t("branchNamePlaceholder")
                : t("optional")
          }
          size="sm"
          spellCheck={false}
          value={branchName}
          onChange={onBranchNameChange}
        />
      </div>

      <fieldset
        aria-describedby={visibilityHintId}
        className="mx-4 mt-3 min-w-0 space-y-1"
      >
        <legend className="mb-1 text-xs font-semibold text-ink-2">
          {t("visibility.label")}
        </legend>
        <div className="inline-flex flex-wrap gap-1 rounded-lg border border-line-soft bg-ivory p-1">
          {SCRATCH_VISIBILITIES.map((option) => {
            const Icon = option === "private" ? LockClosedIcon : UsersIcon;

            return (
              <Button
                key={option}
                aria-pressed={visibility === option}
                className="aria-pressed:bg-paper aria-pressed:text-ink"
                isDisabled={pending || Boolean(linkedTaskId)}
                size="sm"
                type="button"
                variant="ghost"
                onPress={() => onVisibilityChange(option)}
              >
                <Icon aria-hidden="true" className="size-4" />
                {t(`visibility.${option}`)}
              </Button>
            );
          })}
        </div>
        <p className="text-xs text-mute" id={visibilityHintId}>
          {t(
            linkedTaskId
              ? "visibility.linkedLockedHint"
              : visibility === "private"
                ? "visibility.privateHint"
                : "visibility.projectHint",
          )}
        </p>
      </fieldset>
    </>
  );
}

export function ScratchWorkspaceFooterBar({
  hasSelectablePlacement,
  placementSelection,
  machineSelectOptions,
  readOnlyMachineLabel,
  onPlacementChange,
  options,
  optionsReady,
  projectId,
  onProjectChange,
  projectConversation,
  baseBranch,
  onBaseBranchChange,
  onRetryBranches,
  capabilityCount,
  contextCount,
  pending,
}: {
  hasSelectablePlacement: boolean;
  placementSelection: string;
  machineSelectOptions: Array<{ value: string; label: string }>;
  readOnlyMachineLabel: string;
  onPlacementChange: (selection: string) => void;
  options: LaunchOptions | null;
  optionsReady: boolean;
  projectId: string;
  onProjectChange: (projectId: string) => void;
  projectConversation: boolean;
  baseBranch: string;
  onBaseBranchChange: (branch: string) => void;
  onRetryBranches: () => void;
  capabilityCount: number;
  contextCount: number;
  pending: boolean;
}): ReactElement {
  const t = useTranslations("scratch");
  const common = useTranslations("common");

  return (
    <div
      className={clsx(
        commandBand,
        "flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3",
      )}
    >
      {hasSelectablePlacement ? (
        <div className="flex items-center gap-1.5">
          <MachineIcon />
          <SelectField
            aria-label={t("machine")}
            disabled={pending}
            options={machineSelectOptions}
            size="sm"
            testId="scratch-machine-selector"
            value={placementSelection}
            onChange={onPlacementChange}
          />
        </div>
      ) : (
        <span className={contextPill}>
          <MachineIcon />
          <span>{readOnlyMachineLabel}</span>
        </span>
      )}
      <div className="flex items-center gap-1.5">
        <ProjectIcon />
        <SelectField
          aria-label={t("project")}
          disabled={projectConversation || pending}
          options={(options?.projects ?? []).map((project) => ({
            value: project.id,
            label: project.name,
          }))}
          size="sm"
          value={projectId}
          onChange={onProjectChange}
        />
      </div>
      <div className="flex items-center gap-1.5">
        <BranchIcon />
        <SelectField
          aria-label={t("baseBranch")}
          disabled={!optionsReady || pending}
          options={(optionsReady && options ? options.branches : []).map(
            (branch) => ({
              value: branch,
              label: branch,
            }),
          )}
          size="sm"
          value={
            optionsReady && options && options.branches.includes(baseBranch)
              ? baseBranch
              : ""
          }
          onChange={onBaseBranchChange}
        />
        {optionsReady && options?.branchesUnavailable ? (
          <span
            className="inline-flex items-center gap-1.5 rounded-md border border-attention/40 bg-attention-soft px-2 py-0.5 text-[11.5px] text-ink"
            role="status"
          >
            <span>{t("branchesUnavailable")}</span>
            <Button
              disabled={pending}
              size="sm"
              type="button"
              variant="ghost"
              onClick={onRetryBranches}
            >
              {common("retry")}
            </Button>
          </span>
        ) : null}
      </div>
      <span className={contextPill} title={t("capabilities")}>
        <CapabilityIcon />
        <span className="min-w-0 truncate">{t("capabilities")}</span>
        <span className="rounded-full bg-ivory px-1.5 py-0.5 font-mono text-[11px] text-mute">
          {capabilityCount}
        </span>
      </span>
      {contextCount > 0 ? (
        <span className={contextPill}>
          <PaperclipIcon />
          <span>{contextCount}</span>
        </span>
      ) : null}
    </div>
  );
}
