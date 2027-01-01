import type { LaunchOptions as LaunchOptionsPayload } from "@/components/board/launch/launch-pure";
import type {
  RelationCandidate,
  RelationsEditorLabels,
} from "@/components/social/relations-editor";
import type {
  CheckStrictness,
  ExecutionPolicy,
  ExecutionPolicyOverrides,
  ExecutionPreset,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type { TaskRelationView } from "@/lib/social/relations";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { ReactNode } from "react";

import { runnerLabel } from "@/components/board/launch/launch-pure";
import { expandExecutionPolicy } from "@/lib/runs/execution-policy";

export { runnerLabel };

export type EditableTaskField = "title" | "prompt";
export type PromotionMode = "" | "local_merge" | "pull_request";
export type ExecutionPresetChoice = "" | ExecutionPreset;

export type LaunchFlowOption = {
  id: string;
  name: string;
  enabled: boolean;
  disabledReason?: string | null;
};

export type LaunchRunnerOption = {
  id: string;
  adapter: string;
  capabilityAgent: string;
  model: string;
  readinessStatus: string;
  enabled: boolean;
};

export type LaunchOptions = Pick<
  LaunchOptionsPayload,
  | "assignedAgent"
  | "taskAgents"
  | "selectedRunnerId"
  | "defaultBaseBranch"
  | "defaultTargetBranch"
  | "deliveryPolicyDefault"
  | "executionPolicyDefault"
  | "branches"
  | "branchesUnavailable"
> & {
  flows: LaunchFlowOption[];
  runners: LaunchRunnerOption[];
};

export type TranslationFn = (key: string) => string;

export const EXECUTION_PRESET_LABEL: Record<ExecutionPreset, string> = {
  supervised: "execPresetSupervised",
  assisted: "execPresetAssisted",
  unattended: "execPresetUnattended",
};

export const FLOW_DISABLED_REASON_LABEL: Record<string, string> = {
  incompatible: "editFlowIncompatible",
  no_revision: "editFlowNoRevision",
  not_enabled: "editFlowNotEnabled",
  not_installed: "editFlowNotInstalled",
  setup_failed: "editFlowSetupFailed",
  setup_pending: "editFlowSetupPending",
  unsupported_schema: "editFlowUnsupportedSchema",
  untrusted: "editFlowUntrusted",
  runner_unresolved: "editFlowRunnerUnavailable",
  flow_capability_unavailable: "editFlowCapabilityUnavailable",
};

export type TaskEditableTarget = {
  taskId: string;
  number: number;
  keyRef: string;
  revision?: number;
  targetOnly?: boolean;
  title: string;
  prompt: string;
  flowId: string | null;
  assignedAgentLinkId?: string | null;
  targetRevision?: number;
  runnerId: string | null;
  baseBranch: string | null;
  targetBranch: string | null;
  promotionMode: "local_merge" | "pull_request" | null;
  executionPolicy: ExecutionPolicy | null;
  priority: TaskPriority;
  relations: TaskRelationView[];
};

export interface TaskInlineEditableFieldProps {
  slug: string;
  taskNumber: number;
  expectedRevision?: number;
  field: EditableTaskField;
  value: string;
  canEdit: boolean;
  className?: string;
  href?: string;
  multiline?: boolean;
  renderView?: (value: string) => ReactNode;
}

export interface TaskCardEditModalProps {
  card: TaskEditableTarget;
  slug: string;
  canEdit: boolean;
  relationCandidates: RelationCandidate[];
  triggerClassName?: string;
}

export function taskApiPath(slug: string, taskNumber: number): string {
  return `/api/projects/${encodeURIComponent(slug)}/tasks/${taskNumber}`;
}

export function relationLabels(
  tTaskDetail: TranslationFn,
): RelationsEditorLabels {
  return {
    title: tTaskDetail("relationsTitle"),
    empty: tTaskDetail("relationsEmpty"),
    add: tTaskDetail("relationsAdd"),
    adding: tTaskDetail("relationsAdding"),
    numberPlaceholder: tTaskDetail("relationsNumberPlaceholder"),
    searchPlaceholder: tTaskDetail("relationsSearchPlaceholder"),
    searchNoResults: tTaskDetail("relationsSearchNoResults"),
    remove: tTaskDetail("relationsRemove"),
    kindOut: {
      blocks: tTaskDetail("relationKind.blocks"),
      depends_on: tTaskDetail("relationKind.dependsOn"),
      parent_of: tTaskDetail("relationKind.parentOf"),
      requires: tTaskDetail("relationKind.requires"),
      duplicate_of: tTaskDetail("relationKind.duplicateOf"),
    },
    kindIn: {
      blocks: tTaskDetail("relationKindInverse.blocks"),
      depends_on: tTaskDetail("relationKindInverse.dependsOn"),
      parent_of: tTaskDetail("relationKindInverse.parentOf"),
      requires: tTaskDetail("relationKindInverse.requires"),
      duplicate_of: tTaskDetail("relationKindInverse.duplicateOf"),
    },
    errorConfig: tTaskDetail("relationsErrorConfig"),
    errorNotFound: tTaskDetail("relationsErrorNotFound"),
    errorForbidden: tTaskDetail("errorForbidden"),
    errorGeneric: tTaskDetail("errorGeneric"),
  };
}

export function flowDisabledReasonLabel(
  flow: LaunchFlowOption,
  tBoard: TranslationFn,
): string {
  if (!flow.disabledReason) return tBoard("editFlowUnavailable");

  return tBoard(
    FLOW_DISABLED_REASON_LABEL[flow.disabledReason] ?? "editFlowUnavailable",
  );
}

export function flowOptionLabel(
  flow: LaunchFlowOption,
  tBoard: TranslationFn,
): string {
  if (flow.enabled) return flow.name;

  return `${flow.name} · ${flowDisabledReasonLabel(flow, tBoard)}`;
}

export function expandFlowOptions(
  flowId: string,
  options: LaunchOptions | null,
): LaunchFlowOption[] {
  const flows = options?.flows ?? [];

  if (!flowId || flows.some((flow) => flow.id === flowId)) return flows;

  return [
    ...flows,
    {
      id: flowId,
      name: flowId,
      enabled: false,
      disabledReason: "no_revision",
    },
  ];
}

export function expandRunnerOptions(
  runnerId: string,
  options: LaunchOptions | null,
): LaunchRunnerOption[] {
  const runners = options?.runners ?? [];

  if (!runnerId || runners.some((runner) => runner.id === runnerId)) {
    return runners;
  }

  return [
    ...runners,
    {
      id: runnerId,
      adapter: runnerId,
      capabilityAgent: runnerId,
      model: runnerId,
      readinessStatus: "Ready",
      enabled: true,
    },
  ];
}

export type ExecutionPolicySetters = {
  setExecPreset: (value: ExecutionPresetChoice) => void;
  setExecChecks: (value: CheckStrictness) => void;
  setExecHumanGate: (value: HumanGateAutonomy) => void;
  setExecPromotion: (value: PromotionTrigger) => void;
};

export function applyExecutionPolicyAxes(
  policy: ExecutionPolicy,
  setters: Omit<ExecutionPolicySetters, "setExecPreset">,
): void {
  const expanded = expandExecutionPolicy(policy);

  setters.setExecChecks(expanded.checks);
  setters.setExecHumanGate(expanded.humanGate);
  setters.setExecPromotion(expanded.promotion);
}

export function resetExecutionPolicy(
  policy: ExecutionPolicy | null,
  setters: ExecutionPolicySetters,
): void {
  if (!policy) {
    setters.setExecPreset("");
    applyExecutionPolicyAxes({ preset: "supervised" }, setters);

    return;
  }

  setters.setExecPreset(policy.preset);
  applyExecutionPolicyAxes(policy, setters);
}

export function buildExecutionPolicy(args: {
  initialPolicy: ExecutionPolicy | null;
  preset: ExecutionPresetChoice;
  checks: CheckStrictness;
  humanGate: HumanGateAutonomy;
  promotion: PromotionTrigger;
}): ExecutionPolicy | null {
  if (args.preset === "") return null;

  const base = expandExecutionPolicy({ preset: args.preset });
  const preservedOverrides: ExecutionPolicyOverrides =
    args.initialPolicy?.preset === args.preset
      ? { ...(args.initialPolicy.overrides ?? {}) }
      : {};

  if (args.checks === base.checks) {
    delete preservedOverrides.checks;
  } else {
    preservedOverrides.checks = args.checks;
  }

  if (args.humanGate === base.humanGate) {
    delete preservedOverrides.humanGate;
  } else {
    preservedOverrides.humanGate = args.humanGate;
  }

  if (args.promotion === base.promotion) {
    delete preservedOverrides.promotion;
  } else {
    preservedOverrides.promotion = args.promotion;
  }

  return Object.keys(preservedOverrides).length > 0
    ? { preset: args.preset, overrides: preservedOverrides }
    : { preset: args.preset };
}

export function deriveTaskEditContext(args: {
  card: TaskEditableTarget;
  assignedAgentLinkId: string;
  flowId: string;
  options: LaunchOptions | null;
}) {
  const agentSelected = args.assignedAgentLinkId !== "";
  const previewAgent =
    agentSelected &&
    args.options?.assignedAgent?.linkId === args.assignedAgentLinkId &&
    args.options.assignedAgent.targetBranchOrigin
      ? args.options.assignedAgent
      : null;
  const editBase =
    !agentSelected ||
    ((previewAgent?.workspace === "worktree" ||
      previewAgent?.workspace === "repo_read") &&
      !previewAgent.baseOverrideOrigin &&
      !previewAgent.baseBranchFixed);
  const editTarget =
    !agentSelected ||
    (previewAgent?.workspace === "worktree" &&
      args.options?.deliveryPolicyDefault.strategy !== "publish_branch");
  const targetChanged =
    (args.card.assignedAgentLinkId ?? "") !== args.assignedAgentLinkId ||
    (args.card.flowId ?? "") !== args.flowId;

  return { agentSelected, previewAgent, editBase, editTarget, targetChanged };
}

export function buildTaskEditRequestBody(args: {
  card: TaskEditableTarget;
  targetChanged: boolean;
  agentSelected: boolean;
  assignedAgentLinkId: string;
  flowId: string;
  title: string;
  prompt: string;
  priority: TaskPriority;
  editBase: boolean;
  baseBranch: string;
  editTarget: boolean;
  targetBranch: string;
  runnerId: string;
  promotionMode: PromotionMode;
  execPreset: ExecutionPresetChoice;
  execChecks: CheckStrictness;
  execHumanGate: HumanGateAutonomy;
  execPromotion: PromotionTrigger;
}): Record<string, unknown> {
  const executionTarget =
    args.assignedAgentLinkId !== ""
      ? { kind: "agent" as const, attachmentId: args.assignedAgentLinkId }
      : args.flowId !== ""
        ? { kind: "flow" as const, flowId: args.flowId }
        : { kind: "unassigned" as const };
  const targetPatch = {
    expectedRevision: args.card.revision,
    ...(args.targetChanged
      ? { executionTarget, expectedTargetRevision: args.card.targetRevision }
      : {}),
  };

  if (args.card.targetOnly) return targetPatch;

  return {
    ...targetPatch,
    title: args.title,
    prompt: args.prompt,
    priority: args.priority,
    ...(args.editBase ? { baseBranch: args.baseBranch.trim() || null } : {}),
    ...(args.editTarget
      ? { targetBranch: args.targetBranch.trim() || null }
      : {}),
    ...(args.agentSelected
      ? { runnerId: null }
      : {
          runnerId: args.runnerId || null,
          promotionMode: args.promotionMode || null,
          executionPolicy: buildExecutionPolicy({
            initialPolicy: args.card.executionPolicy,
            preset: args.execPreset,
            checks: args.execChecks,
            humanGate: args.execHumanGate,
            promotion: args.execPromotion,
          }),
        }),
  };
}
