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

type ExecutionEditKey =
  | "preset"
  | "checks"
  | "humanGate"
  | "promotion"
  | "budget"
  | "autonomousCompletion";

export function useLaunchPolicy() {
  const [baseBranch, setBaseBranch] = useState("");
  const [targetBranch, setTargetBranch] = useState("");
  const [policyStrategy, setPolicyStrategy] =
    useState<DeliveryPolicyStrategy>("merge");
  const [policyPush, setPolicyPush] = useState<DeliveryPolicyPush>("never");
  const [policyTrigger, setPolicyTrigger] =
    useState<DeliveryPolicyTrigger>("manual");
  const [execPreset, setExecPreset] = useState<ExecutionPreset>("supervised");
  const [execChecks, setExecChecks] = useState<CheckStrictness>("strict");
  const [execHumanGate, setExecHumanGate] = useState<HumanGateAutonomy>("stop");
  const [execPromotion, setExecPromotion] =
    useState<PromotionTrigger>("manual");
  const [execCompletion, setExecCompletion] = useState(false);
  const [execAdvancedOpen, setExecAdvancedOpen] = useState(false);
  const [execBudget, setExecBudget] = useState<BudgetTextAxis>({});
  const [execBudgetOpen, setExecBudgetOpen] = useState(false);
  const [executionBaseline, setExecutionBaseline] =
    useState<ExecutionPolicy | null>(null);
  const [executionEdits, setExecutionEdits] = useState<
    ReadonlySet<ExecutionEditKey>
  >(new Set());
  const [budgetChanges, setBudgetChanges] = useState<BudgetTextAxis>({});

  const applyPolicyDefaults = useCallback((payload: LaunchOptions): void => {
    const fallback = branchFallback(payload);
    const base = payload.defaultBaseBranch ?? fallback;
    const target = payload.defaultTargetBranch ?? fallback;

    setBaseBranch(base);
    setTargetBranch(target);
    setPolicyStrategy(payload.deliveryPolicyDefault.strategy);
    setPolicyPush(payload.deliveryPolicyDefault.push);
    setPolicyTrigger(payload.deliveryPolicyDefault.trigger);

    const eff = expandExecutionPolicy(payload.executionPolicyDefault);

    setExecutionBaseline(payload.executionPolicyDefault);
    setExecutionEdits(new Set());
    setBudgetChanges({});
    setExecBudget(launchBudgetText(eff.budget));
    setExecPreset(eff.preset);
    setExecChecks(eff.checks);
    setExecHumanGate(eff.humanGate);
    setExecPromotion(eff.promotion);
    setExecCompletion(eff.autonomousCompletion === "evidence_gated");
  }, []);

  const publishesBranch = policyStrategy === "publish_branch";
  const currentPolicy = useMemo<DeliveryPolicy>(
    () =>
      deliveryPolicyForLaunch({
        strategy: policyStrategy,
        push: policyPush,
        trigger: policyTrigger,
        targetBranch: targetBranch || baseBranch,
      }),
    [baseBranch, policyPush, policyStrategy, policyTrigger, targetBranch],
  );

  const onExecPresetChange = useCallback((preset: ExecutionPreset): void => {
    const eff = expandExecutionPolicy({ preset });

    setExecPreset(preset);
    setExecChecks(eff.checks);
    setExecHumanGate(eff.humanGate);
    setExecPromotion(eff.promotion);
    setExecCompletion(false);
    setExecutionEdits(
      (current) =>
        new Set([
          ...current,
          "preset",
          "checks",
          "humanGate",
          "promotion",
          "autonomousCompletion",
        ]),
    );
  }, []);

  const markExecutionEdit = useCallback((key: ExecutionEditKey): void => {
    setExecutionEdits((current) => new Set([...current, key]));
  }, []);

  const onBudgetChange = useCallback(
    (scope: BudgetScope, field: BudgetField, value: string): void => {
      setExecBudget((prev) => ({
        ...prev,
        [scope]: { ...(prev[scope] ?? {}), [field]: value },
      }));
      setBudgetChanges((prev) => ({
        ...prev,
        [scope]: { ...(prev[scope] ?? {}), [field]: value },
      }));
      setExecutionEdits((current) => new Set([...current, "budget"]));
    },
    [],
  );

  const budgetAxis = useMemo(
    () =>
      editedLaunchBudget(
        executionBaseline?.overrides?.budget ?? {},
        budgetChanges,
      ),
    [executionBaseline, budgetChanges],
  );

  const currentExecutionPolicy = useMemo<ExecutionPolicy>(() => {
    if (executionBaseline && executionEdits.size === 0)
      return executionBaseline;
    const base = expandExecutionPolicy({ preset: execPreset });
    const overrides: ExecutionPolicyOverrides = {
      ...executionBaseline?.overrides,
    };

    if (executionEdits.has("checks")) {
      if (execChecks === base.checks) delete overrides.checks;
      else overrides.checks = execChecks;
    }
    if (executionEdits.has("humanGate")) {
      if (execHumanGate === base.humanGate) delete overrides.humanGate;
      else overrides.humanGate = execHumanGate;
    }
    if (executionEdits.has("promotion")) {
      if (execPromotion === base.promotion) delete overrides.promotion;
      else overrides.promotion = execPromotion;
    }
    if (executionEdits.has("budget")) {
      if (budgetAxis) overrides.budget = budgetAxis;
      else delete overrides.budget;
    }
    if (executionEdits.has("autonomousCompletion")) {
      if (execCompletion) overrides.autonomousCompletion = "evidence_gated";
      else delete overrides.autonomousCompletion;
    }

    return Object.keys(overrides).length
      ? { preset: execPreset, overrides }
      : { preset: execPreset };
  }, [
    budgetAxis,
    execChecks,
    execHumanGate,
    execPreset,
    execPromotion,
    execCompletion,
    executionBaseline,
    executionEdits,
  ]);

  const budgetInvalid = useMemo(
    () => budgetTextHasInvalid(execBudget),
    [execBudget],
  );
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
    setBaseBranch,
    targetBranch,
    setTargetBranch,
    policyStrategy,
    setPolicyStrategy,
    policyPush,
    setPolicyPush,
    policyTrigger,
    setPolicyTrigger,
    publishesBranch,
    currentPolicy,
    execPreset,
    execChecks,
    setExecChecks,
    execHumanGate,
    setExecHumanGate,
    execPromotion,
    setExecPromotion,
    execCompletion,
    setExecCompletion,
    execAdvancedOpen,
    setExecAdvancedOpen,
    execBudget,
    execBudgetOpen,
    setExecBudgetOpen,
    budgetInvalid,
    unattendedUnbounded,
    execLocks,
    currentExecutionPolicy,
    executionPolicyEdited: executionEdits.size > 0,
    applyPolicyDefaults,
    onExecPresetChange,
    markExecutionEdit,
    onBudgetChange,
  };
}
