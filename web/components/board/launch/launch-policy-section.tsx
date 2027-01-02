"use client";

import type {
  DeliveryPolicyPush,
  DeliveryPolicyStrategy,
  DeliveryPolicyTrigger,
} from "@/lib/runs/delivery-policy";
import type {
  BudgetScope,
  CheckStrictness,
  ExecutionPreset,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type {
  AvailablePackageVersion,
  BudgetField,
  LaunchOptions,
  RunnerResolutionWarning,
  SelectOption,
  VersionChoice,
} from "@/components/board/launch/launch-pure";
import type { useLaunchPolicy } from "@/components/board/launch/use-launch-policy";
import type { ReactElement } from "react";

import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";

import {
  BudgetScopeFields,
  FIELD_LABEL_CLASS,
  LaunchSelect,
} from "@/components/board/launch/launch-budget-fields";
import { LaunchPackagesSection } from "@/components/board/launch/launch-packages-section";
import {
  branchFallback,
  policyChanged,
} from "@/components/board/launch/launch-pure";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { automaticDeliveryPushesRemote } from "@/lib/runs/delivery-policy";
import { expandExecutionPolicy } from "@/lib/runs/execution-policy";

export function LaunchPolicySection({
  options,
  busy,
  branchOptions,
  waitForSource,
  runnerResolutionWarnings,
  packageVersions,
  packageVersionsOpen,
  setupNotice,
  publicationSelection,
  allowFlowPublication,
  policy,
  onTogglePackageVersionsOpen,
  onSelectPackageVersion,
  onApplyPackageUpdate,
  onAuthorizeFlowPublication,
}: {
  options: LaunchOptions;
  busy: boolean;
  branchOptions: Array<SelectOption<string>>;
  waitForSource: boolean;
  runnerResolutionWarnings: RunnerResolutionWarning[];
  packageVersions: Record<string, VersionChoice>;
  packageVersionsOpen: boolean;
  setupNotice: string | null;
  publicationSelection: string | null;
  allowFlowPublication: boolean;
  policy: ReturnType<typeof useLaunchPolicy>;
  onTogglePackageVersionsOpen: (open: boolean) => void;
  onSelectPackageVersion: (
    packageInstallId: string,
    value: VersionChoice,
  ) => void;
  onApplyPackageUpdate: (pkg: AvailablePackageVersion) => void;
  onAuthorizeFlowPublication: (checked: boolean) => void;
}): ReactElement {
  const t = useTranslations("launch");
  const tRun = useTranslations("run");

  const isAssignedAgent = Boolean(options.assignedAgent);
  const targetOverridden = isAssignedAgent
    ? policy.targetBranchEdited
    : policy.targetBranch !== (options.defaultTargetBranch ?? branchFallback(options));
  const isAssignedNonCode =
    options.assignedAgent?.workspace === "none" ||
    options.assignedAgent?.workspace === "repo_read";
  const isAssignedAutoMergeBlocked =
    isAssignedAgent &&
    (policy.policyStrategy === "merge" ||
      policy.policyStrategy === "rebase_merge" ||
      policy.policyStrategy === "ai_rebase_merge");
  const defaultPolicy = options.deliveryPolicyDefault;
  const restrictions = options.deliveryPolicyRestrictions ?? null;
  const strategyAllowed = (strategy: DeliveryPolicyStrategy): boolean =>
    !restrictions?.allowedStrategies ||
    restrictions.allowedStrategies.includes(strategy);
  const autoPushDisallowed = restrictions?.allowAutoPush === false;
  const autoTriggerDisallowed = restrictions?.allowAutoTrigger === false;
  const strategyPushesRemote = automaticDeliveryPushesRemote(
    policy.policyStrategy,
    policy.currentPolicy.push,
  );
  const strategyOptions: Array<SelectOption<DeliveryPolicyStrategy>> = [
    {
      id: "merge",
      label: t("strategyMerge"),
      disabled: !strategyAllowed("merge"),
    },
    {
      id: "rebase_merge",
      label: t("strategyRebaseMerge"),
      disabled: isAssignedNonCode || !strategyAllowed("rebase_merge"),
    },
    {
      id: "pull_request",
      label: t("strategyPullRequest"),
      disabled: isAssignedNonCode || !strategyAllowed("pull_request"),
    },
    {
      id: "ai_rebase_merge",
      label: t("strategyAiRebaseMerge"),
      disabled: isAssignedAgent || !strategyAllowed("ai_rebase_merge"),
    },
    {
      id: "publish_branch",
      label: t("strategyPublishBranch"),
      disabled:
        isAssignedNonCode ||
        !strategyAllowed("publish_branch") ||
        autoPushDisallowed ||
        autoTriggerDisallowed,
    },
  ];
  const pushOptions: Array<SelectOption<DeliveryPolicyPush>> = [
    { id: "never", label: t("pushNever") },
    {
      id: "on_success",
      label: t("pushOnSuccess"),
      disabled: isAssignedNonCode || autoPushDisallowed,
    },
  ];
  const triggerOptions: Array<SelectOption<DeliveryPolicyTrigger>> = [
    { id: "manual", label: t("triggerManual") },
    {
      id: "auto_on_ready",
      label: t("triggerAutoOnReady"),
      disabled:
        isAssignedNonCode ||
        isAssignedAutoMergeBlocked ||
        autoTriggerDisallowed ||
        (autoPushDisallowed && strategyPushesRemote),
    },
  ];
  const execPresetOptions: Array<SelectOption<ExecutionPreset>> = [
    { id: "supervised", label: t("execPresetSupervised") },
    { id: "assisted", label: t("execPresetAssisted") },
    { id: "unattended", label: t("execPresetUnattended") },
  ];
  const execChecksOptions: Array<SelectOption<CheckStrictness>> = [
    { id: "strict", label: t("execChecksStrict") },
    {
      id: "advisory",
      label: t("execChecksAdvisory"),
      disabled: policy.execLocks.relaxedChecksDisabled,
    },
    {
      id: "skip",
      label: t("execChecksSkip"),
      disabled: policy.execLocks.relaxedChecksDisabled,
    },
  ];
  const execHumanGateOptions: Array<SelectOption<HumanGateAutonomy>> = [
    { id: "stop", label: t("execHumanGateStop") },
    {
      id: "auto_pass",
      label: t("execHumanGateAutoPass"),
      disabled: policy.execLocks.autoPassDisabled,
    },
  ];
  const execPromotionOptions: Array<SelectOption<PromotionTrigger>> = [
    { id: "manual", label: t("execPromotionManual") },
    {
      id: "auto_on_ready",
      label: t("execPromotionAuto"),
      disabled: policy.execLocks.autoPromoteDisabled,
    },
  ];

  const defaultExec = expandExecutionPolicy(options.executionPolicyDefault);
  const execChanged =
    policy.execPreset !== defaultExec.preset ||
    policy.execChecks !== defaultExec.checks ||
    policy.execHumanGate !== defaultExec.humanGate ||
    policy.execPromotion !== defaultExec.promotion;
  const execGuardActive =
    policy.execLocks.relaxedChecksDisabled ||
    policy.execLocks.autoPassDisabled ||
    policy.execLocks.autoPromoteDisabled;

  const budgetFieldLabels: Record<BudgetField, string> = {
    maxTokens: t("budgetMaxTokens"),
    hardMaxTokens: t("budgetHardMaxTokens"),
    warnAtPct: t("budgetWarnPct"),
    consecutiveFailures: t("budgetConsecutiveFailures"),
    wallClockMinutes: t("budgetWallClockMinutes"),
  };
  const budgetFieldPlaceholders: Partial<Record<BudgetField, string>> = {
    hardMaxTokens: t("budgetHardMaxHint"),
    warnAtPct: "80",
  };

  return (
    <>
      {options.assignedAgent?.workspace !== "none" || runnerResolutionWarnings.length > 0 ? (
        <details
          className="rounded-[10px] border border-line-soft bg-ivory/50 p-3"
          data-testid="launch-advanced-options"
        >
          <summary className="cursor-pointer font-mono text-[11px] font-semibold text-mute hover:text-ink">
            {t("advanced")}
          </summary>
          {options.assignedAgent?.workspace !== "none" ? (
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className={FIELD_LABEL_CLASS}>
                  {tRun("baseBranch")}
                  {policy.baseBranch !==
                  (options.defaultBaseBranch ?? branchFallback(options)) ? (
                    <b className="ml-2 text-amber">{t("override")}</b>
                  ) : null}
                </span>
                {options.assignedAgent?.baseBranchFixed ? (
                  <span className="break-all font-mono text-xs">{options.defaultBaseBranch}</span>
                ) : (
                  <LaunchSelect
                    disabled={options.branchesUnavailable}
                    label={tRun("baseBranch")}
                    options={branchOptions}
                    value={
                      options.branches.includes(policy.baseBranch) || waitForSource
                        ? policy.baseBranch
                        : ""
                    }
                    onChange={policy.setBaseBranch}
                  />
                )}
              </div>
              {!isAssignedNonCode && !policy.publishesBranch ? (
                <div className="flex flex-col gap-1">
                  <span className={FIELD_LABEL_CLASS}>
                    {tRun("targetBranch")}
                    {targetOverridden ? (
                      <b className="ml-2 text-amber">{t("override")}</b>
                    ) : null}
                  </span>
                  <LaunchSelect
                    disabled={options.branchesUnavailable}
                    label={tRun("targetBranch")}
                    options={branchOptions}
                    value={
                      options.branches.includes(policy.targetBranch) ||
                      waitForSource
                        ? policy.targetBranch
                        : ""
                    }
                    onChange={policy.setTargetBranch}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {runnerResolutionWarnings.length > 0 ? (
            <div
              className="flex gap-2 rounded-[8px] border border-attention/40 bg-attention-soft px-3 py-2 text-[12px] text-attention"
              role="status"
            >
              <ExclamationTriangleIcon
                aria-hidden="true"
                className="mt-[1px] size-4 shrink-0"
              />
              <div className="min-w-0">
                <p className="font-semibold">
                  {t("runnerResolutionWarningTitle")}
                </p>
                <ul className="mt-1 flex list-disc flex-col gap-1 pl-4 font-mono text-[10px] leading-snug">
                  {runnerResolutionWarnings.map((warning) => (
                    <li key={warning.slotKey}>{warning.message}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}

          <LaunchPackagesSection
            busy={busy}
            options={options}
            packageVersions={packageVersions}
            packageVersionsOpen={packageVersionsOpen}
            setupNotice={setupNotice}
            onApplyPackageUpdate={onApplyPackageUpdate}
            onSelectVersion={onSelectPackageVersion}
            onToggleOpen={onTogglePackageVersionsOpen}
          />

          {!isAssignedNonCode ? (
            <div className="rounded-[10px] border border-line-soft bg-ivory/50 p-3">
              <div className="mb-2 flex items-center justify-between gap-3">
                <h3 className="text-[13px] font-semibold text-ink">
                  {t("deliveryPolicy")}
                </h3>
                {policyChanged(policy.currentPolicy, defaultPolicy) ? (
                  <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-amber">
                    {t("override")}
                  </span>
                ) : null}
              </div>
              <div className="grid gap-3 md:grid-cols-3">
                <div className="flex flex-col gap-1">
                  <span className={FIELD_LABEL_CLASS}>{t("strategy")}</span>
                  <LaunchSelect
                    label={t("strategy")}
                    options={strategyOptions}
                    value={policy.policyStrategy}
                    onChange={(nextStrategy) => {
                      policy.setPolicyStrategy(nextStrategy);
                      if (
                        options.assignedAgent &&
                        (nextStrategy === "merge" ||
                          nextStrategy === "rebase_merge" ||
                          nextStrategy === "ai_rebase_merge") &&
                        policy.currentPolicy.trigger === "auto_on_ready"
                      ) {
                        policy.setPolicyTrigger("manual");
                      }
                    }}
                  />
                </div>
                {!policy.publishesBranch ? (
                  <>
                    {policy.policyStrategy !== "pull_request" ? (
                      <div className="flex flex-col gap-1">
                        <span className={FIELD_LABEL_CLASS}>{t("push")}</span>
                        <LaunchSelect
                          label={t("push")}
                          options={pushOptions}
                          value={policy.currentPolicy.push}
                          onChange={policy.setPolicyPush}
                        />
                      </div>
                    ) : null}
                    {!policy.requireManualReview ? (
                      <div className="flex flex-col gap-1">
                        <span className={FIELD_LABEL_CLASS}>{t("trigger")}</span>
                        <LaunchSelect
                          label={t("trigger")}
                          options={triggerOptions}
                          value={policy.currentPolicy.trigger}
                          onChange={policy.setPolicyTrigger}
                        />
                      </div>
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>
          ) : null}
        </details>
      ) : null}

      {publicationSelection !== null && (
        <CheckboxField
          isSelected={allowFlowPublication}
          onChange={onAuthorizeFlowPublication}
        >
          {t("authorizeFlowPublication")}
        </CheckboxField>
      )}
      {(options.autonomousCompletionAvailable || policy.execCompletion) && (
        <CheckboxField
          disabled={
            !policy.execCompletion &&
            (!options.autonomousCompletionAvailable ||
              policy.execChecks !== "strict")
          }
          isSelected={policy.execCompletion}
          onChange={policy.setExecCompletion}
        >
          {t("allowAutonomousCompletion")}
        </CheckboxField>
      )}

      <div className="rounded-[10px] border border-line-soft bg-ivory/50 p-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="text-[13px] font-semibold text-ink">
            {t("executionControl")}
          </h3>
          {execChanged ? (
            <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-amber">
              {t("override")}
            </span>
          ) : null}
        </div>
        <div className="grid items-end gap-3 md:grid-cols-2">
          <div className="flex flex-col gap-1">
            <span className={FIELD_LABEL_CLASS}>{t("execPreset")}</span>
            <LaunchSelect
              label={t("execPreset")}
              options={execPresetOptions}
              value={policy.execPreset}
              onChange={policy.onExecPresetChange}
            />
          </div>
          <Button
            aria-expanded={policy.execAdvancedOpen}
            className="h-auto justify-start self-end whitespace-normal text-left"
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => policy.setExecAdvancedOpen((v) => !v)}
          >
            {policy.execAdvancedOpen
              ? t("execAdvancedHide")
              : t("execAdvancedShow")}
          </Button>
        </div>
        {policy.execAdvancedOpen ? (
          <div className="mt-3 grid gap-3 md:grid-cols-3">
            <div className="flex flex-col gap-1">
              <span className={FIELD_LABEL_CLASS}>{t("execChecks")}</span>
              <LaunchSelect
                label={t("execChecks")}
                options={execChecksOptions}
                value={policy.execChecks}
                onChange={policy.setExecChecks}
              />
            </div>
            <div className="flex flex-col gap-1">
              <span className={FIELD_LABEL_CLASS}>{t("execHumanGate")}</span>
              <LaunchSelect
                label={t("execHumanGate")}
                options={execHumanGateOptions}
                value={policy.execHumanGate}
                onChange={policy.setExecHumanGate}
              />
            </div>
            {!isAssignedAgent ? (
              <div className="flex flex-col gap-1">
                <span className={FIELD_LABEL_CLASS}>{t("execPromotion")}</span>
                <LaunchSelect
                  label={t("execPromotion")}
                  options={execPromotionOptions}
                  value={policy.execPromotion}
                  onChange={policy.setExecPromotion}
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {policy.execAdvancedOpen && execGuardActive ? (
          <p className="mt-2 font-mono text-[10px] text-mute">
            {t("execNoBlindShip")}
          </p>
        ) : null}
      </div>

      <div className="rounded-[10px] border border-line-soft bg-ivory/50 p-3">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="text-[13px] font-semibold text-ink">
            {t("budgetTitle")}
          </h3>
          <Button
            aria-expanded={policy.execBudgetOpen}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => policy.setExecBudgetOpen((v) => !v)}
          >
            {policy.execBudgetOpen ? t("budgetHide") : t("budgetShow")}
          </Button>
        </div>
        <p className="font-mono text-[10px] text-mute">{t("budgetHint")}</p>
        {policy.execBudgetOpen ? (
          <div className="mt-3 flex flex-col gap-3">
            {(["run", "task", "tree"] as readonly BudgetScope[]).map(
              (scope) => (
                <BudgetScopeFields
                  key={scope}
                  fieldLabels={budgetFieldLabels}
                  fieldPlaceholders={budgetFieldPlaceholders}
                  heading={t(`budgetScope.${scope}`)}
                  invalidLabel={t("budgetInvalid")}
                  scope={scope}
                  values={policy.execBudget[scope] ?? {}}
                  onChange={(field, value) =>
                    policy.onBudgetChange(scope, field, value)
                  }
                />
              ),
            )}
          </div>
        ) : null}
        {policy.unattendedUnbounded ? (
          <p
            className="mt-2 flex items-start gap-1.5 rounded-[8px] border border-attention/40 bg-attention-soft px-2.5 py-2 font-mono text-[10.5px] leading-[1.5] text-attention"
            data-testid="budget-unattended-hint"
            role="note"
          >
            <ExclamationTriangleIcon
              aria-hidden="true"
              className="mt-px h-3.5 w-3.5 shrink-0"
            />
            {t("budgetUnattendedHint")}
          </p>
        ) : null}
      </div>
    </>
  );
}
