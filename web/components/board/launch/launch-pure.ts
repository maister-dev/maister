import type { ProjectDefaultRunnerReadiness } from "../../../../runtime/execution-host-project-binding";
import type { ConsensusRunnerSlotPreview } from "@/lib/acp-runners/consensus-preflight";
import type { FlowRunnerSlotPreview } from "@/lib/acp-runners/flow-preflight";
import type { TaskLaunchHostOptions } from "@/lib/execution-host/project-preference";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type {
  DeliveryPolicy,
  DeliveryTargetOrigin,
  ProjectDeliveryPolicyRestrictions,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type {
  BudgetAxis,
  BudgetLimits,
  BudgetScope,
  ExecutionPolicy,
} from "@/lib/runs/execution-policy";
import type { TaskIsolationPreview } from "@/lib/tasks/launch-isolation";
import type { AgentBaseOverride } from "@/lib/tasks/agent-base-branch";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { TaskLaunchLifecycle } from "@/lib/tasks/launch-v2-receipt";
import type { TaskQualificationSummary } from "@/lib/tasks/qualification-queries";
import type { TaskLaunchStatusCode } from "@/lib/tasks/task-next-action";
import type { AttachmentEligibilityBlocker } from "@/lib/tasks/execution-target-schema";

export type LaunchTaskAgentOption = {
  linkId: string;
  agentId: string;
  name: string;
  packageName: string;
  eligible: boolean;
  blockers: readonly AttachmentEligibilityBlocker[];
};

export type LaunchAssignedAgentSummary = LaunchTaskAgentOption & {
  runnerId: string | null;
  workspace?: "none" | "repo_read" | "worktree";
  deliveryObligation?: "code_delivery" | "non_code_report" | null;
  targetBranchOrigin?: DeliveryTargetOrigin;
  baseBranchFixed?: boolean;
  baseOverrideOrigin?: AgentBaseOverride["origin"];
  automaticDeliverySupported?: boolean;
  continuationSupport: "supported" | "resume_unsupported";
};

import { launchAutoPromote, unheldDeliveryTrigger } from "@/lib/runs/delivery-trigger";
import { readLaunchErrorDetails } from "@/lib/runs/launch-progress";
import { buildScheduledLaunchBody as buildSharedScheduledLaunchBody } from "@/lib/scheduled-launches/draft";

export type LaunchFlowOption = {
  id: string;
  refId: string;
  name: string;
  version: string | null;
  enabled: boolean;
  isTaskDefault: boolean;
};

// M39 Stream B (ADR-107): a project's attached centralized package with a newer
// cut and/or uncut Studio edits — the launch dialog's per-package choice.
// ADR-132: `try_once` = run this launch on the newer cut WITHOUT moving the
// project pin (offered exactly when `adopt` is).
export type VersionChoice = "keep" | "adopt" | "cut_and_adopt" | "try_once";

export type AvailablePackageVersion = {
  packageInstallId: string;
  attachmentId: string;
  localPackageId: string;
  newerCutInstallId: string | null;
  packageName: string;
  localPackageName: string;
  currentVersionLabel: string;
  newerVersionLabel: string | null;
  hasUncutEdits: boolean;
  offeredOptions: VersionChoice[];
};

export function deriveInitialDisclosureState({
  hasNewerCut,
  hasUncutEdits,
}: {
  hasNewerCut: boolean;
  hasUncutEdits: boolean;
}): boolean {
  return hasNewerCut || hasUncutEdits;
}

export type LaunchRunnerOption = {
  id: string;
  label: string;
  adapter: string;
  capabilityAgent: string;
  model: string;
  readinessStatus: string;
  enabled: boolean;
  pinnedModel: { model: string; source: string };
};

export type RunnerResolutionWarning = {
  code: "runner_intent_soft_mismatch";
  slotKey: string;
  sessionName?: string;
  requested: {
    capabilityAgent: string;
    model?: string;
    providerKind?: string;
  };
  launched: {
    runnerId: string;
    capabilityAgent: string;
    model: string;
    providerKind: string;
  };
  message: string;
};

export type LaunchSessionOption = {
  sessionName: string;
  runnerId: string | null;
  label: string | null;
  overridable: boolean;
  warning: RunnerResolutionWarning | null;
};

export type LaunchVerdict = {
  launchable: boolean;
  reason: string;
  incompatibilityReason?: string | null;
};

export type LaunchOptions = {
  isolation?: TaskIsolationPreview;
  enforcementRefusal?: NodeEnforcementRefusal | null;
  executionHostOptions?: TaskLaunchHostOptions;
  placementV2?: TaskLaunchPlacementPolicy;
  activeVersionedLaunch?: TaskLaunchLifecycle;
  activeLaunchPlacement?: TaskLaunchPlacementPolicy;
  competingLaunch?: true;
  assignedHost?: { id: string; displayName: string };
  enrolledChoices?: Array<{ id: string; displayName: string }>;
  enrolledChoicesCursor?: string;
  primarySessionName?: string;
  launchability: {
    launchable: boolean;
    reason: string;
    blockers: Array<{ kind: string; label: string }>;
  };
  // ADR-119: additive force-relaunch verdict. Present on every response, but
  // typed optional so an older/partial payload still gates via launchability.
  relaunch?: LaunchVerdict;
  flows: LaunchFlowOption[];
  assignedAgent?: LaunchAssignedAgentSummary;
  taskAgents?: LaunchTaskAgentOption[];
  runners: LaunchRunnerOption[];
  selectedHostRunner?: {
    id: string;
    displayName: string;
    runnerId?: string;
    readiness: ProjectDefaultRunnerReadiness;
  } | null;
  sessions?: LaunchSessionOption[];
  runnerSlots?: FlowRunnerSlotPreview[];
  consensusRunnerSlots?: ConsensusRunnerSlotPreview[];
  selectedFlowRevisionId?: string | null;
  flowPublicationRequired?: boolean;
  autonomousCompletionAvailable?: boolean;
  enabledFlowRevisionId?: string | null;
  canConfigureRunnerBindings?: boolean;
  canManagePackages?: boolean;
  canCutPackages?: boolean;
  selectedFlowId: string;
  selectedRunnerId: string | null;
  selectedRunnerWarning?: RunnerResolutionWarning | null;
  branches: string[];
  branchesUnavailable?: boolean;
  defaultBaseBranch: string | null;
  defaultTargetBranch: string | null;
  deliveryPolicyDefault: DeliveryPolicy;
  deliveryPolicyRestrictions?: ProjectDeliveryPolicyRestrictions | null;
  executionPolicyDefault: ExecutionPolicy;
  availablePackageVersions: AvailablePackageVersion[];
  task: {
    projectSlug: string;
    projectId: string;
    number: number;
    flowId?: string | null;
    assignedAgentLinkId?: string | null;
    targetRevision?: number;
    revision: number;
  };
  settingsToken: string | null;
  qualification: TaskQualificationSummary | null;
  activeLaunch: TaskLaunchReceipt | null;
  launchStatus?: TaskLaunchStatusCode | null;
};

// Only the non-keep choices are sent — the server treats keep (and an absent
// map) identically as "launch on the pin".
export function nonKeepPackageVersions(
  choices: Record<string, VersionChoice>,
): Record<string, VersionChoice> | undefined {
  const entries = Object.entries(choices).filter(([, v]) => v !== "keep");

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export type SelectOption<T extends string> = {
  id: T;
  label: string;
  disabled?: boolean;
};

const LAUNCH_UNAVAILABLE_REASON_KEY: Record<string, string> = {
  blocked: "launchUnavailableReason.blocked",
  busy: "launchUnavailableReason.busy",
  crashed: "launchUnavailableReason.crashed",
  flagged: "launchUnavailableReason.flagged",
  clarification_pending: "launchUnavailableReason.clarificationPending",
  flow_missing: "launchUnavailableReason.flowMissing",
  incompatible: "launchUnavailableReason.incompatible",
  not_enabled: "launchUnavailableReason.notEnabled",
  no_revision: "launchUnavailableReason.noRevision",
  not_installed: "launchUnavailableReason.notInstalled",
  setup_failed: "launchUnavailableReason.setupFailed",
  setup_pending: "launchUnavailableReason.setupPending",
  target_terminal: "launchUnavailableReason.targetTerminal",
  unsupported_schema: "launchUnavailableReason.unsupportedSchema",
  untrusted: "launchUnavailableReason.untrusted",
  runner_unresolved: "launchUnavailableReason.runnerUnresolved",
  flow_capability_unavailable: "launchUnavailableReason.capabilityUnavailable",
  queue_paused: "launchUnavailableReason.queuePaused",
  launch_task_held: "launchUnavailableReason.flagged",
  target_ineligible: "launchUnavailableReason.targetIneligible",
  launch_target_unavailable: "launchUnavailableReason.fixedSourceUnavailable",
  assignment_changed: "launchUnavailableReason.assignmentChanged",
  concurrent_primary_agent_forbidden:
    "launchUnavailableReason.concurrentPrimaryAgentForbidden",
  delivery_policy_inconsistent:
    "launchUnavailableReason.deliveryPolicyInconsistent",
  automatic_participation_unavailable:
    "launchUnavailableReason.automaticParticipationUnavailable",
};

export type LaunchPreviewSelection = {
  flowId: string;
  runnerId: string;
  executionHostId?: string;
  packageVersions?: string;
  draftKey?: string;
  heldKey?: string;
};

export function launchHostValue(placement: TaskLaunchPlacementPolicy): string {
  return placement.kind === "pinned" ? placement.executionHostId : "anyEligible";
}

export function launchPreviewMatches(
  preview: LaunchPreviewSelection | null,
  selection: LaunchPreviewSelection,
): boolean {
  return (
    preview?.flowId === selection.flowId &&
    preview.runnerId === selection.runnerId &&
    preview.executionHostId === selection.executionHostId &&
    (preview.packageVersions ?? "") === (selection.packageVersions ?? "") &&
    (preview.draftKey ?? "") === (selection.draftKey ?? "") &&
    (!selection.heldKey || selection.heldKey === preview.heldKey)
  );
}

export function runnerLaunchErrorLabel(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("details" in error)) return null;

  return readLaunchErrorDetails(error.details)?.label ?? null;
}

export function launchPreconditionMessage(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;

  const candidate = error as { code?: unknown; message?: unknown };

  if (
    candidate.code !== "PRECONDITION" ||
    typeof candidate.message !== "string"
  ) {
    return null;
  }

  const message = candidate.message.trim();

  return message.length > 0 ? message : null;
}

export interface LaunchPopoverProps {
  taskId: string;
  label: string;
  disabledLabel: string;
  disabledReason?: string;
  trackingOnly?: boolean;
  hasRuns?: boolean;
  // ADR-119: the runs-history "Run again" button. When true, the create gate
  // reads the `relaunch` (force) verdict and the POST carries allowConcurrent.
  forceRelaunch?: boolean;
}

// ADR-119: the verdict the create button gates on — the force `relaunch` verdict
// in force mode (falls back to `launchability` for an older payload), else the
// manual `launchability` verdict.
export function effectiveLaunchVerdict<
  L extends LaunchVerdict,
  R extends LaunchVerdict,
>(options: { launchability: L; relaunch?: R }, forceRelaunch: boolean): L | R {
  if (forceRelaunch && options.relaunch) return options.relaunch;

  return options.launchability;
}

// Selection data carries no admission authority. The caller chooses the explicit
// launch operation and adds the server revision/settings token separately.
export function buildLaunchBody(args: {
  taskId: string;
  flowId: string;
  assignedAgent?: {
    agentId: string;
    targetRevision: number;
    workspace?: "none" | "repo_read" | "worktree";
  } | null;
  runnerId: string;
  initialRunnerId: string | null;
  baseBranch: string;
  targetBranch: string;
  deliveryPolicy?: StoredDeliveryPolicy;
  executionPolicy?: ExecutionPolicy;
  packageVersions?: Record<string, VersionChoice>;
}): Record<string, unknown> {
  if (args.assignedAgent) {
    const workspace = args.assignedAgent.workspace ?? "worktree";
    const body: Record<string, unknown> = {
      taskId: args.taskId,
      agentId: args.assignedAgent.agentId,
      workspace,
      expectedTargetRevision: args.assignedAgent.targetRevision,
      ...(args.deliveryPolicy !== undefined
        ? { deliveryPolicy: args.deliveryPolicy }
        : {}),
      ...(args.executionPolicy ? { executionPolicy: args.executionPolicy } : {}),
    };

    if (args.runnerId && args.runnerId !== args.initialRunnerId)
      body.runnerId = args.runnerId;
    if (workspace !== "none" && args.baseBranch)
      body.baseBranch = args.baseBranch;
    if (workspace === "worktree" && args.targetBranch)
      body.targetBranch = args.targetBranch;

    return body;
  }

  const body: Record<string, unknown> = {
    taskId: args.taskId,
    flowId: args.flowId,
    deliveryPolicy: args.deliveryPolicy,
    executionPolicy: args.executionPolicy,
    packageVersions: nonKeepPackageVersions(args.packageVersions ?? {}),
  };

  if (args.runnerId && args.runnerId !== args.initialRunnerId)
    body.runnerId = args.runnerId;
  if (args.baseBranch) body.baseBranch = args.baseBranch;
  if (args.targetBranch) body.targetBranch = args.targetBranch;

  return body;
}

export function prPushWarningKey(
  runKind: "flow" | "agent",
  deliveryPolicy: DeliveryPolicy,
  executionPolicy: ExecutionPolicy,
): "prAutomaticPush" | "prManualPush" | "prPushAfterRelease" {
  if (launchAutoPromote(deliveryPolicy)) return "prAutomaticPush";
  const trigger = unheldDeliveryTrigger({ runKind, deliveryPolicySnapshot: deliveryPolicy, executionPolicy });

  return trigger === "auto_on_ready" ? "prPushAfterRelease" : "prManualPush";
}

export function buildScheduledLaunchBody(args: {
  taskId: string;
  flowId: string;
  runnerId: string;
  initialRunnerId: string | null;
  baseBranch: string;
  targetBranch: string;
  deliveryPolicy: DeliveryPolicy;
  executionPolicy: ExecutionPolicy;
  packageVersions?: Record<string, VersionChoice>;
  scheduledLocalTime: string;
  timezone: string;
  disambiguation: "earlier" | "later";
  isAmbiguous?: boolean;
}): {
  taskId: string;
  scheduledLocalTime: string;
  timezone: string;
  disambiguation?: "earlier" | "later";
  launchRequest: Record<string, unknown>;
} {
  const { taskId: _taskId, ...launchRequest } = buildLaunchBody(args);
  const shared = buildSharedScheduledLaunchBody({
    taskId: args.taskId,
    scheduledLocalTime: args.scheduledLocalTime,
    timezone: args.timezone,
    disambiguation: args.disambiguation,
    isAmbiguous: args.isAmbiguous,
  });

  return {
    ...shared,
    launchRequest: {
      ...launchRequest,
      autoPromote: launchAutoPromote(args.deliveryPolicy),
    },
  };
}

export function branchFallback(options: LaunchOptions): string {
  return (
    options.defaultBaseBranch ??
    options.defaultTargetBranch ??
    options.branches[0] ??
    ""
  );
}

export function runnerLabel(
  runner: Pick<LaunchRunnerOption, "id" | "model">,
): string {
  return `${runner.id} · ${runner.model}`;
}

export function launchUnavailableReasonMessage(
  reason: string,
  translate: (key: string) => string,
): string {
  const key = LAUNCH_UNAVAILABLE_REASON_KEY[reason];

  return translate(key ?? "launchUnavailableReason.technical");
}

export function launchVerdictReasonMessage(
  verdict: LaunchVerdict,
  translate: (key: string) => string,
): string {
  return (
    verdict.incompatibilityReason ??
    launchUnavailableReasonMessage(verdict.reason, translate)
  );
}

export function launchRunnerResolutionWarnings(
  options: Pick<
    LaunchOptions,
    "selectedRunnerId" | "selectedRunnerWarning" | "sessions"
  >,
  currentRunnerId: string,
): RunnerResolutionWarning[] {
  const warnings = new Map<string, RunnerResolutionWarning>();

  if (
    currentRunnerId === (options.selectedRunnerId ?? "") &&
    options.selectedRunnerWarning
  ) {
    warnings.set(
      options.selectedRunnerWarning.slotKey,
      options.selectedRunnerWarning,
    );
  }

  for (const session of options.sessions ?? []) {
    if (session.warning) warnings.set(session.warning.slotKey, session.warning);
  }

  return [...warnings.values()];
}

export function policyChanged(
  current: DeliveryPolicy,
  baseline: DeliveryPolicy,
): boolean {
  return (
    current.strategy !== baseline.strategy ||
    current.push !== baseline.push ||
    current.trigger !== baseline.trigger ||
    current.targetBranch !== baseline.targetBranch
  );
}

// Budget inputs are held as raw text so an in-progress / invalid value can be
// rejected inline (positive int only) before it is pruned into a BudgetAxis.
export type BudgetField = keyof BudgetLimits;
export type BudgetTextLimits = Partial<Record<BudgetField, string>>;
export type BudgetTextAxis = Partial<Record<BudgetScope, BudgetTextLimits>>;

// Run/Task share the four token/failure fields; Tree adds wall-clock minutes.
export const BUDGET_SCOPE_FIELDS: Record<BudgetScope, BudgetField[]> = {
  run: ["maxTokens", "hardMaxTokens", "warnAtPct", "consecutiveFailures"],
  task: ["maxTokens", "hardMaxTokens", "warnAtPct", "consecutiveFailures"],
  tree: [
    "maxTokens",
    "hardMaxTokens",
    "warnAtPct",
    "consecutiveFailures",
    "wallClockMinutes",
  ],
};

// A field value is "invalid" when it is non-empty and not a positive integer
// (empty = unlimited, allowed). warnAtPct additionally caps at 100.
export function isBudgetFieldInvalid(field: BudgetField, raw: string): boolean {
  const trimmed = raw.trim();

  if (trimmed === "") return false;
  const n = Number(trimmed);

  if (!Number.isInteger(n) || n <= 0) return true;

  return field === "warnAtPct" && n > 100;
}

export function budgetTextHasInvalid(text: BudgetTextAxis): boolean {
  return (Object.keys(BUDGET_SCOPE_FIELDS) as BudgetScope[]).some((scope) =>
    BUDGET_SCOPE_FIELDS[scope].some((field) =>
      isBudgetFieldInvalid(field, text[scope]?.[field] ?? ""),
    ),
  );
}

// Prune the raw text axis to a sparse BudgetAxis: only positive-int fields
// survive, only non-empty scopes are emitted — so the snapshot stays minimal.
export function pruneBudgetText(text: BudgetTextAxis): BudgetAxis | null {
  const axis: BudgetAxis = {};

  for (const scope of Object.keys(BUDGET_SCOPE_FIELDS) as BudgetScope[]) {
    const limits: BudgetLimits = {};

    for (const field of BUDGET_SCOPE_FIELDS[scope]) {
      const raw = (text[scope]?.[field] ?? "").trim();

      if (raw === "") continue;
      const n = Number(raw);

      if (Number.isInteger(n) && n > 0) limits[field] = n;
    }

    if (Object.keys(limits).length > 0) axis[scope] = limits;
  }

  return Object.keys(axis).length > 0 ? axis : null;
}

export function launchBudgetText(budget: BudgetAxis): BudgetTextAxis {
  return Object.fromEntries(
    (Object.keys(BUDGET_SCOPE_FIELDS) as BudgetScope[]).map((scope) => [
      scope,
      Object.fromEntries(
        BUDGET_SCOPE_FIELDS[scope].flatMap((field) => {
          const value = budget[scope]?.[field];

          return value == null ? [] : [[field, String(value)]];
        }),
      ),
    ]),
  );
}

/** Overlay only edited fields, retaining ceilings the compact form does not expose. */
export function editedLaunchBudget(
  budget: BudgetAxis,
  changes: BudgetTextAxis,
): BudgetAxis | null {
  const next: BudgetAxis = Object.fromEntries(
    Object.entries(budget).map(([scope, limits]) => [scope, { ...limits }]),
  );

  for (const scope of Object.keys(BUDGET_SCOPE_FIELDS) as BudgetScope[]) {
    if (!changes[scope]) continue;
    const limits = { ...next[scope] };

    for (const field of BUDGET_SCOPE_FIELDS[scope]) {
      const raw = changes[scope]?.[field];

      if (raw === undefined) continue;
      if (raw.trim() === "") delete limits[field];
      else if (!isBudgetFieldInvalid(field, raw)) limits[field] = Number(raw);
    }
    if (Object.keys(limits).length) next[scope] = limits;
    else delete next[scope];
  }

  return Object.keys(next).length ? next : null;
}

export function deriveLaunchBranchOptions(
  options: LaunchOptions | null,
  baseBranch: string,
  targetBranch: string,
): Array<SelectOption<string>> {
  const seen = new Set<string>();
  const list: Array<SelectOption<string>> = [];

  for (const branch of options?.branches ?? []) {
    if (!seen.has(branch)) {
      seen.add(branch);
      list.push({ id: branch, label: branch });
    }
  }
  if (options?.branchesUnavailable) {
    for (const fallback of [
      baseBranch,
      targetBranch,
      options.defaultBaseBranch,
      options.defaultTargetBranch,
    ]) {
      if (fallback && !seen.has(fallback)) {
        seen.add(fallback);
        list.push({ id: fallback, label: fallback });
      }
    }
  }

  return list;
}

export function deriveLaunchHostOptions({
  options,
  projectDefault,
  enrolledChoices,
  labels,
}: {
  options: LaunchOptions | null;
  projectDefault?: TaskLaunchPlacementPolicy;
  enrolledChoices: Array<{ id: string; displayName: string }>;
  labels: {
    automatic: string;
    defaultLabel: string;
    defaultNamed: (name: string) => string;
  };
}): {
  automaticDefault: boolean;
  hostOptions: Array<SelectOption<string>>;
} {
  const defaultHostId =
    projectDefault?.kind === "pinned"
      ? projectDefault.executionHostId
      : options?.executionHostOptions?.defaultExecutionHostId;
  const defaultHost =
    defaultHostId &&
    [
      options?.selectedHostRunner,
      ...enrolledChoices,
      ...(options?.executionHostOptions?.hosts ?? []),
    ].find((host) => host?.id === defaultHostId);
  const automaticDefault = projectDefault?.kind === "anyEligible";
  const hostOptions: Array<SelectOption<string>> =
    options?.executionHostOptions ||
    options?.placementV2 ||
    enrolledChoices.length
      ? [
          {
            id: "default",
            label: automaticDefault
              ? labels.automatic
              : defaultHost
                ? labels.defaultNamed(defaultHost.displayName)
                : labels.defaultLabel,
          },
          ...(!automaticDefault &&
          (enrolledChoices.length || options?.placementV2)
            ? [{ id: "anyEligible", label: labels.automatic }]
            : []),
          ...Array.from(
            [
              ...(options?.executionHostOptions?.hosts ?? []),
              ...enrolledChoices,
            ]
              .reduce((map, { id, displayName }) => {
                if (!map.has(id)) map.set(id, { id, label: displayName });

                return map;
              }, new Map<string, SelectOption<string>>())
              .values(),
          ),
        ]
      : [];

  return { automaticDefault, hostOptions };
}

export interface LaunchDialogDerivedState {
  flowOptions: Array<SelectOption<string>>;
  runnerOptions: Array<SelectOption<string>>;
  assignedName: string | undefined;
  launchVerdict: LaunchVerdict | null;
  waitForSource: boolean;
  createDisabled: boolean;
  scheduleDisabled: boolean;
  showOverride: boolean;
}

export function deriveLaunchDialogState(input: {
  options: LaunchOptions | null;
  forceRelaunch: boolean;
  busy: boolean;
  pending: boolean;
  loadingOptions: boolean;
  previewBlocked: boolean;
  hasAttempt: boolean;
  storageUnavailable: boolean;
  allowFlowPublication: boolean;
  execCompletion: boolean;
  savingBinding: boolean;
  flowId: string;
  runnerId: string;
  baseBranch: string;
  targetBranch: string;
  currentPolicy: DeliveryPolicy;
  hasPackageSetup: boolean;
  budgetInvalid: boolean;
  schedulePreviewInvalidOrPast: boolean;
  hasRunnerDraft: boolean;
  assignedHostId: string | null;
  enrolledChoices: Array<{ id: string; displayName: string }>;
}): LaunchDialogDerivedState {
  const { options } = input;
  const flowOptions: Array<SelectOption<string>> =
    options?.flows.map((flow) => ({
      id: flow.id,
      disabled: !flow.enabled,
      label: flow.name,
    })) ?? [];
  const runnerOptions: Array<SelectOption<string>> =
    options?.runners.map((runner) => ({
      id: runner.id,
      disabled:
        !runner.enabled ||
        (!options.placementV2 && runner.readinessStatus !== "Ready"),
      label: runnerLabel(runner),
    })) ?? [];
  const assignedName = input.assignedHostId
    ? [
        options?.assignedHost,
        options?.selectedHostRunner,
        ...input.enrolledChoices,
      ].find((host) => host?.id === input.assignedHostId)?.displayName
    : undefined;
  const launchVerdict = options
    ? effectiveLaunchVerdict(options, input.forceRelaunch)
    : null;
  const requiresBranchSelection = options?.assignedAgent?.workspace !== "none";
  const waitForSource = Boolean(
    requiresBranchSelection &&
    options?.placementV2 &&
    options.branchesUnavailable &&
    input.baseBranch &&
    input.baseBranch === options.defaultBaseBranch &&
    input.targetBranch === options.defaultTargetBranch,
  );
  const createDisabled =
    input.busy ||
    input.pending ||
    input.loadingOptions ||
    input.previewBlocked ||
    input.hasAttempt ||
    input.storageUnavailable ||
    !launchVerdict?.launchable ||
    Boolean(options?.flowPublicationRequired && !input.allowFlowPublication) ||
    Boolean(input.execCompletion && !options?.autonomousCompletionAvailable) ||
    input.savingBinding ||
    (!input.flowId && !options?.assignedAgent) ||
    (requiresBranchSelection &&
      (!input.baseBranch ||
        (!waitForSource && !options?.branches.includes(input.baseBranch)))) ||
    input.hasPackageSetup ||
    input.budgetInvalid;
  const scheduleDisabled = Boolean(
    createDisabled ||
    waitForSource ||
    input.schedulePreviewInvalidOrPast ||
    input.hasRunnerDraft ||
    options?.flowPublicationRequired ||
    options?.assignedAgent,
  );
  const showOverride =
    options !== null &&
    (input.flowId !== options.selectedFlowId ||
      input.runnerId !== (options.selectedRunnerId ?? "") ||
      input.baseBranch !==
        (options.defaultBaseBranch ?? branchFallback(options)) ||
      input.targetBranch !==
        (options.defaultTargetBranch ?? branchFallback(options)) ||
      policyChanged(input.currentPolicy, options.deliveryPolicyDefault));

  return {
    flowOptions,
    runnerOptions,
    assignedName,
    launchVerdict,
    waitForSource,
    createDisabled,
    scheduleDisabled,
    showOverride,
  };
}
