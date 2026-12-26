"use client";

import type {
  CapabilityOption,
  LaunchOptions,
  ScratchLaunchResponse,
} from "@/components/scratch/launcher/scratch-launcher-types";
import type { LaunchStage } from "@/lib/runs/launch-progress";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { McpSelect } from "@/components/mcp/mcp-select";
import {
  summaryButton,
  toggleId,
} from "@/components/scratch/launcher/scratch-launcher-types";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";

function CapabilityGroup({
  label,
  options,
  selectedIds,
  onToggle,
  readOnly,
  disabled,
  note,
}: {
  label: string;
  options: CapabilityOption[];
  selectedIds?: string[];
  onToggle?: (id: string) => void;
  // readOnly: the selection is not user-controlled (scratch skills are always
  // broad, FR-C3) — every option is shown as included and cannot be toggled.
  readOnly?: boolean;
  disabled?: boolean;
  note?: string;
}): ReactElement | null {
  if (options.length === 0) return null;

  return (
    <details className="rounded-lg border border-line bg-paper">
      <summary className={summaryButton}>
        <span>{label}</span>
        <span className="rounded-full bg-ivory px-2 py-0.5 text-[10px] text-mute">
          {readOnly
            ? options.length
            : `${selectedIds?.length ?? 0}/${options.length}`}
        </span>
      </summary>
      <div className="border-t border-line-soft p-1.5">
        {note ? (
          <p className="px-1.5 pb-1 font-mono text-[10px] leading-snug text-mute">
            {note}
          </p>
        ) : null}
        {options.map((option) => (
          <CheckboxField
            key={option.id}
            aria-label={option.label}
            disabled={readOnly || disabled}
            isSelected={readOnly || (selectedIds?.includes(option.id) ?? false)}
            onChange={() => {
              if (!readOnly && !disabled) onToggle?.(option.id);
            }}
          >
            <span className="block truncate font-semibold text-ink">
              {option.label}
            </span>
            <span className="block truncate font-mono text-[10.5px] text-mute">
              {option.source} · {option.enforceability}
            </span>
          </CheckboxField>
        ))}
      </div>
    </details>
  );
}

export function ScratchRunnerCapabilitiesSection({
  options,
  optionsState,
  optionsReady,
  runnerId,
  capabilityCount,
  mcpIds,
  onMcpIdsChange,
  ruleIds,
  onRuleIdsChange,
  agentDefinitionIds,
  onAgentDefinitionIdsChange,
  restrictionIds,
  onRestrictionIdsChange,
  pending,
  launchStage,
  acceptedRun,
  stoppingAccepted,
  error,
  onRetryOptions,
  onAbortLaunch,
  onOpenRun,
  onStopAcceptedLaunch,
  onDismissAcceptedRun,
}: {
  options: LaunchOptions | null;
  optionsState: "loading" | "ready" | "failed";
  optionsReady: boolean;
  runnerId: string;
  capabilityCount: number;
  mcpIds: string[];
  onMcpIdsChange: (next: string[]) => void;
  ruleIds: string[];
  onRuleIdsChange: (updater: (current: string[]) => string[]) => void;
  agentDefinitionIds: string[];
  onAgentDefinitionIdsChange: (updater: (current: string[]) => string[]) => void;
  restrictionIds: string[];
  onRestrictionIdsChange: (updater: (current: string[]) => string[]) => void;
  pending: boolean;
  launchStage: LaunchStage | null;
  acceptedRun: ScratchLaunchResponse | null;
  stoppingAccepted: boolean;
  error: string | null;
  onRetryOptions: () => void;
  onAbortLaunch: () => void;
  onOpenRun: (run: ScratchLaunchResponse) => void;
  onStopAcceptedLaunch: () => void;
  onDismissAcceptedRun: () => void;
}): ReactElement {
  const t = useTranslations("scratch");

  return (
    <>
      <details className="rounded-lg border border-line bg-[color-mix(in_oklab,var(--ivory)_55%,var(--paper))]">
        <summary className={summaryButton}>
          <span>{t("capabilities")}</span>
          <span className="rounded-full bg-paper px-2 py-0.5 text-[10px] text-mute">
            {capabilityCount} · {t("capabilitiesHint")}
          </span>
        </summary>
        <div className="grid gap-2 border-t border-line-soft p-3 md:grid-cols-2 xl:grid-cols-5">
          <details className="rounded-lg border border-line bg-paper">
            <summary className={summaryButton}>
              <span>{t("mcps")}</span>
              <span className="rounded-full bg-ivory px-2 py-0.5 text-[10px] text-mute">
                {mcpIds.length}/{options?.capabilities.mcps.length ?? 0}
              </span>
            </summary>
            <div className="border-t border-line-soft p-1.5">
              <McpSelect
                labels={{
                  empty: t("mcpNoneSelected"),
                  sourceLabels: {
                    platform: t("mcpSourcePlatform"),
                    project: t("mcpSourceProject"),
                    package: t("mcpSourcePackage"),
                    "flow-package": t("mcpSourcePackage"),
                    custom: t("mcpSourceCustom"),
                  },
                }}
                options={(options?.capabilities.mcps ?? []).map((option) => ({
                  value: option.id,
                  label: option.label,
                  source: option.source,
                  detail: option.enforceability,
                }))}
                readOnly={pending}
                testid="scratch-mcps"
                values={mcpIds}
                onChange={onMcpIdsChange}
              />
            </div>
          </details>
          <CapabilityGroup
            readOnly
            label={t("skills")}
            note={t("skillsAllIncluded")}
            options={options?.capabilities.skills ?? []}
          />
          <CapabilityGroup
            disabled={pending}
            label={t("rules")}
            options={options?.capabilities.rules ?? []}
            selectedIds={ruleIds}
            onToggle={(id) => onRuleIdsChange((current) => toggleId(current, id))}
          />
          <CapabilityGroup
            disabled={pending}
            label={t("agentPacks")}
            options={options?.capabilities.agentDefinitions ?? []}
            selectedIds={agentDefinitionIds}
            onToggle={(id) =>
              onAgentDefinitionIdsChange((current) => toggleId(current, id))
            }
          />
          <CapabilityGroup
            disabled={pending}
            label={t("restrictions")}
            options={options?.capabilities.restrictions ?? []}
            selectedIds={restrictionIds}
            onToggle={(id) =>
              onRestrictionIdsChange((current) => toggleId(current, id))
            }
          />
        </div>
      </details>

      {optionsState === "loading" ? (
        <p className="text-sm text-mute" role="status">
          {t("loadingOptions")}
        </p>
      ) : optionsState === "failed" || (optionsReady && !runnerId) ? (
        <div
          className="flex items-center gap-2 text-sm text-ink-2"
          role={optionsState === "failed" ? "alert" : "status"}
        >
          <span>
            {optionsState === "failed"
              ? t("optionsUnavailable")
              : t("chooseReadyRunner")}
          </span>
          <Button
            disabled={pending}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onRetryOptions}
          >
            {t("retryOptions")}
          </Button>
        </div>
      ) : null}

      {launchStage ? (
        <div
          aria-live="polite"
          className="flex items-center justify-between gap-3 rounded-lg border border-line bg-paper px-3 py-2 font-mono text-[12px] text-ink-2"
          role="status"
        >
          <span>
            {
              {
                precondition: t("launchStage.precondition"),
                worktree_created: t("launchStage.worktree_created"),
                materializing: t("launchStage.materializing"),
                spawning: t("launchStage.spawning"),
                session_ready: t("launchStage.session_ready"),
                workspace_preparing: t("launchStage.workspace_preparing"),
              }[launchStage]
            }
          </span>
          {!acceptedRun ? (
            launchStage === "precondition" ||
            launchStage === "worktree_created" ||
            launchStage === "materializing" ? (
              <Button
                size="sm"
                type="button"
                variant="secondary"
                onClick={onAbortLaunch}
              >
                {t("cancel")}
              </Button>
            ) : launchStage !== "session_ready" ? (
              <span className="text-[11px] text-mute">
                {t("launchStage.committing")}
              </span>
            ) : null
          ) : null}
        </div>
      ) : null}

      {acceptedRun ? (
        <div
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-ink"
          data-testid="scratch-accepted-run-receipt"
          role="status"
        >
          <span>
            {launchStage
              ? t("launchAcceptedActive")
              : t("launchAcceptedDisconnected")}
          </span>
          <div className="flex items-center gap-2">
            <Button
              disabled={stoppingAccepted}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => onOpenRun(acceptedRun)}
            >
              {t("openRun")}
            </Button>
            <Button
              disabled={stoppingAccepted || launchStage === "spawning"}
              size="sm"
              title={
                launchStage === "spawning"
                  ? t("stopDisabledSpawning")
                  : undefined
              }
              type="button"
              variant="danger-soft"
              onClick={onStopAcceptedLaunch}
            >
              {stoppingAccepted ? t("stopping") : t("stop")}
            </Button>
            {!launchStage ? (
              <Button
                disabled={stoppingAccepted}
                size="sm"
                type="button"
                variant="ghost"
                onClick={onDismissAcceptedRun}
              >
                {t("dismiss")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? (
        <div
          className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          role="alert"
        >
          {error}
        </div>
      ) : null}
    </>
  );
}
