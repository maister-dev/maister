"use client";

import type {
  DeliveryPolicy,
  DeliveryPolicyPush,
  DeliveryPolicyStrategy,
  DeliveryPolicyTrigger,
} from "@/lib/runs/delivery-policy";
import type {
  BudgetScope,
  CheckStrictness,
  ExecutionPolicy,
  ExecutionPolicyOverrides,
  ExecutionPreset,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type {
  BudgetField,
  BudgetTextAxis,
  LaunchOptions,
} from "@/components/board/launch/launch-pure";

import { useCallback, useMemo, useState } from "react";

import {
  branchFallback,
  budgetTextHasInvalid,
  editedLaunchBudget,
  launchBudgetText,
} from "@/components/board/launch/launch-pure";
import { deliveryPolicyForLaunch } from "@/lib/runs/delivery-policy";
import {
  blindShipLockedOptions,
  expandExecutionPolicy,
} from "@/lib/runs/execution-policy";

type PolicyDraft = {
  baseBranch?: string;
  targetBranch?: string;
  strategy?: DeliveryPolicyStrategy;
  push?: DeliveryPolicyPush;
  trigger?: DeliveryPolicyTrigger;
};

type ExecutionDraft = {
  preset?: ExecutionPreset;
  checks?: CheckStrictness;
  humanGate?: HumanGateAutonomy;
  promotion?: PromotionTrigger;
  autonomousCompletion?: boolean;
  budget?: BudgetTextAxis;
};

export function useLaunchPolicy(options: LaunchOptions | null) {
  // Placement can resolve an attachment for the first time. Keep only
  // operator edits in state so untouched fields follow the current preview.
  const [draft, setDraft] = useState<PolicyDraft>({});
  const [execution, setExecution] = useState<ExecutionDraft>({});
  const [execAdvancedOpen, setExecAdvancedOpen] = useState(false);
  const [execBudgetOpen, setExecBudgetOpen] = useState(false);
  const resetDraft = useCallback((): void => {
    setDraft({});
    setExecution({});
  }, []);

  const fallback = options ? branchFallback(options) : "";
  const defaultBase = options?.defaultBaseBranch ?? fallback;
  const baseBranch = options?.assignedAgent?.baseBranchFixed ? defaultBase : draft.baseBranch ?? defaultBase;
  const inheritedTarget = options?.assignedAgent?.targetBranchOrigin === "base_derived"
    ? baseBranch
    : options?.defaultTargetBranch ?? fallback;
  const targetBranch = draft.targetBranch ?? inheritedTarget;
  const policyStrategy = draft.strategy ?? options?.deliveryPolicyDefault.strategy ?? "merge";
  const policyPush = draft.push ?? options?.deliveryPolicyDefault.push ?? "never";
  const policyTrigger = draft.trigger ?? options?.deliveryPolicyDefault.trigger ?? "manual";
  const executionBaseline = options?.executionPolicyDefault;
  const defaults = expandExecutionPolicy(executionBaseline ?? { preset: "supervised" });
  const execPreset = execution.preset ?? defaults.preset;
  const execChecks = execution.checks ?? defaults.checks;
  const execHumanGate = execution.humanGate ?? defaults.humanGate;
  const execPromotion = execution.promotion ?? defaults.promotion;
  const execCompletion = execution.autonomousCompletion ?? (defaults.autonomousCompletion === "evidence_gated");
  const execBudget = launchBudgetText(defaults.budget);
  for (const scope of Object.keys(execution.budget ?? {}) as BudgetScope[]) {
    execBudget[scope] = { ...execBudget[scope], ...execution.budget?.[scope] };
  }

  const publishesBranch = policyStrategy === "publish_branch";
  const requireManualReview = options?.assignedAgent?.automaticDeliverySupported === false;
  const currentPolicy = useMemo<DeliveryPolicy>(
    () =>
      deliveryPolicyForLaunch({
        strategy: policyStrategy,
        push: policyPush,
        trigger: policyTrigger,
        targetBranch: targetBranch || baseBranch,
      }, { requireManualReview }),
    [baseBranch, policyPush, policyStrategy, policyTrigger, targetBranch, requireManualReview],
  );

  const onExecPresetChange = useCallback((preset: ExecutionPreset): void => {
    const eff = expandExecutionPolicy({ preset });

    setExecution((current) => ({
      ...current,
      preset,
      checks: eff.checks,
      humanGate: eff.humanGate,
      promotion: eff.promotion,
      autonomousCompletion: false,
    }));
  }, []);

  const onBudgetChange = useCallback(
    (scope: BudgetScope, field: BudgetField, value: string): void => {
      setExecution((current) => ({
        ...current,
        budget: {
          ...current.budget,
          [scope]: { ...current.budget?.[scope], [field]: value },
        },
      }));
    },
    [],
  );

  const budgetAxis = useMemo(
    () =>
      editedLaunchBudget(
        executionBaseline?.overrides?.budget ?? {},
        execution.budget ?? {},
      ),
    [executionBaseline, execution.budget],
  );

  const currentExecutionPolicy = useMemo<ExecutionPolicy>(() => {
    if (executionBaseline && Object.keys(execution).length === 0)
      return executionBaseline;
    const preset = execution.preset ?? executionBaseline?.preset ?? "supervised";
    const base = expandExecutionPolicy({ preset });
    const overrides: ExecutionPolicyOverrides = {
      ...executionBaseline?.overrides,
    };

    if (execution.checks !== undefined) {
      if (execution.checks === base.checks) delete overrides.checks;
      else overrides.checks = execution.checks;
    }
    if (execution.humanGate !== undefined) {
      if (execution.humanGate === base.humanGate) delete overrides.humanGate;
      else overrides.humanGate = execution.humanGate;
    }
    if (execution.promotion !== undefined) {
      if (execution.promotion === base.promotion) delete overrides.promotion;
      else overrides.promotion = execution.promotion;
    }
    if (execution.budget !== undefined) {
      if (budgetAxis) overrides.budget = budgetAxis;
      else delete overrides.budget;
    }
    if (execution.autonomousCompletion !== undefined) {
      if (execution.autonomousCompletion) overrides.autonomousCompletion = "evidence_gated";
      else delete overrides.autonomousCompletion;
    }

    return Object.keys(overrides).length
      ? { preset, overrides }
      : { preset };
  }, [budgetAxis, executionBaseline, execution]);

  const budgetInvalid = budgetTextHasInvalid(execBudget);
  const unattendedUnbounded =
    execPreset === "unattended" && budgetAxis === null;

  const execLocks = useMemo(
    () =>
      blindShipLockedOptions({
        checks: execChecks,
        humanGate: execHumanGate,
        promotion: execPromotion,
        autonomousCompletion: execCompletion ? "evidence_gated" : "off",
      }),
    [execChecks, execHumanGate, execPromotion, execCompletion],
  );

  return {
    baseBranch,
    setBaseBranch: (baseBranch: string) => setDraft((current) => ({ ...current, baseBranch })),
    targetBranch,
    targetBranchEdited: draft.targetBranch !== undefined,
    setTargetBranch: (targetBranch: string) => setDraft((current) => ({ ...current, targetBranch })),
    policyStrategy,
    setPolicyStrategy: (strategy: DeliveryPolicyStrategy) => setDraft((current) => ({ ...current, strategy })),
    policyPush,
    setPolicyPush: (push: DeliveryPolicyPush) => setDraft((current) => ({ ...current, push })),
    policyTrigger,
    setPolicyTrigger: (trigger: DeliveryPolicyTrigger) => setDraft((current) => ({ ...current, trigger })),
    publishesBranch,
    requireManualReview,
    currentPolicy,
    execPreset,
    execChecks,
    setExecChecks: (checks: CheckStrictness) => setExecution((current) => ({ ...current, checks })),
    execHumanGate,
    setExecHumanGate: (humanGate: HumanGateAutonomy) => setExecution((current) => ({ ...current, humanGate })),
    execPromotion,
    setExecPromotion: (promotion: PromotionTrigger) => setExecution((current) => ({ ...current, promotion })),
    execCompletion,
    setExecCompletion: (autonomousCompletion: boolean) => setExecution((current) => ({ ...current, autonomousCompletion })),
    execAdvancedOpen,
    setExecAdvancedOpen,
    execBudget,
    execBudgetOpen,
    setExecBudgetOpen,
    budgetInvalid,
    unattendedUnbounded,
    execLocks,
    currentExecutionPolicy,
    executionPolicyEdited: Object.keys(execution).length > 0,
    resetDraft,
    onExecPresetChange,
    onBudgetChange,
  };
}
