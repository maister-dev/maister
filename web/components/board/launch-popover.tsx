"use client";

import type { LaunchPopoverProps } from "@/components/board/launch/launch-pure";
import type { ReactElement, ReactNode } from "react";

import type { FlowRunnerDraft, TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import type { TaskLaunchHostOptions } from "@/lib/execution-host/project-preference";
import type { ReactElement, ReactNode, Ref } from "react";
import type { FlowRunnerSlotPreview } from "@/lib/acp-runners/flow-preflight";
import type { ConsensusRunnerSlotPreview } from "@/lib/acp-runners/consensus-preflight";
import type {
  DeliveryPolicy,
  DeliveryPolicyPush,
  DeliveryPolicyStrategy,
  DeliveryPolicyTrigger,
} from "@/lib/runs/delivery-policy";
import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { TaskIsolationPreview } from "@/lib/tasks/launch-isolation";
import type { TaskQualificationSummary } from "@/lib/tasks/qualification-queries";
import type { NodeEnforcementRefusal } from "@/lib/flows/enforcement-refusal";
import type {
  BudgetAxis,
  BudgetLimits,
  BudgetScope,
  CheckStrictness,
  ExecutionPolicy,
  ExecutionPolicyOverrides,
  ExecutionPreset,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";

import {
  ArrowPathIcon,
  CheckIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/outline";
import { useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { VersionedTaskLaunchStatus } from "./versioned-task-launch-status";
import { useTaskLaunchIntent } from "./use-task-launch-intent";
import { TaskEnforcementRefusalNotice } from "./task-enforcement-refusal-notice";
import {
  TaskLaunchIntentStatus,
  taskLaunchReasonKey,
} from "./task-launch-intent-status";

import { KNOWN_API_ERROR_CODES } from "@/components/schedules/cron-summary-text";
import { ModalSurface } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { LaunchIsolationPreview } from "@/components/shared/launch-isolation-preview";
import { TaskQualificationSourceFailureNotice } from "@/components/agents/task-qualification-source-failure-notice";
import { readApiErrorBody } from "@/lib/api-error";
import { deliveryPolicyForLaunch } from "@/lib/runs/delivery-policy";
import { readLaunchErrorDetails } from "@/lib/runs/launch-progress";
import {
  blindShipLockedOptions,
  expandExecutionPolicy,
} from "@/lib/runs/execution-policy";
import {
  isOneTimeScheduleInPast,
  OneTimeScheduleFields,
} from "@/components/schedules/one-time-schedule-fields";
import { scheduleUiDebug } from "@/components/schedules/schedule-ui-debug";
import { getBrowserTimezone } from "@/lib/run-schedules/timezones";
import {
  buildScheduledLaunchBody as buildSharedScheduledLaunchBody,
  stableDraftIdempotencyKey,
} from "@/lib/scheduled-launches/draft";
import { describeScheduledLaunchTime } from "@/lib/scheduled-launches/time";
import { useIsClient } from "@/lib/use-is-client";
import {
  isIsolationLaunchReason,
  taskLaunchPublicReason,
} from "@/lib/tasks/launch-reason";
import { TASK_LAUNCH_V2_MEDIA_TYPE, type TaskLaunchLifecycle } from "@/lib/tasks/launch-v2-receipt";

type LaunchFlowOption = {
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
type VersionChoice = "keep" | "adopt" | "cut_and_adopt" | "try_once";

type AvailablePackageVersion = {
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

type LaunchRunnerOption = {
  id: string;
  label: string;
  adapter: string;
  capabilityAgent: string;
  model: string;
  readinessStatus: string;
  enabled: boolean;
  pinnedModel: { model: string; source: string };
};

type RunnerResolutionWarning = {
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

type LaunchSessionOption = {
  sessionName: string;
  runnerId: string | null;
  label: string | null;
  overridable: boolean;
  warning: RunnerResolutionWarning | null;
};

type LaunchVerdict = {
  launchable: boolean;
  reason: string;
  incompatibilityReason?: string | null;
};

type LaunchOptions = {
  enforcementRefusal?: NodeEnforcementRefusal | null;
  isolation?: TaskIsolationPreview;
  executionHostOptions?: TaskLaunchHostOptions;
  placementV2?: TaskLaunchPlacementPolicy;
  activeVersionedLaunch?: TaskLaunchLifecycle;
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
  runners: LaunchRunnerOption[];
  selectedHostRunner?: { id: string; displayName: string; runnerId?: string; readiness: ProjectDefaultRunnerReadiness } | null;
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
  executionPolicyDefault: ExecutionPolicy;
  availablePackageVersions: AvailablePackageVersion[];
  task: {
    projectSlug: string;
    projectId: string;
    number: number;
    flowId?: string | null;
    revision: number;
  };
  settingsToken: string;
  qualification: TaskQualificationSummary | null;
  activeLaunch: TaskLaunchReceipt | null;
};

// Only the non-keep choices are sent — the server treats keep (and an absent
// map) identically as "launch on the pin".
function nonKeepPackageVersions(
  choices: Record<string, VersionChoice>,
): Record<string, VersionChoice> | undefined {
  const entries = Object.entries(choices).filter(([, v]) => v !== "keep");

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

type SelectOption<T extends string> = {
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
};

type LaunchPreviewSelection = {
  flowId: string;
  runnerId: string;
  executionHostId?: string;
  packageVersions?: string;
  draftKey?: string;
};

export function launchPreviewMatches(
  preview: LaunchPreviewSelection | null,
  selection: LaunchPreviewSelection,
): boolean {
  return (
    preview?.flowId === selection.flowId &&
    preview.runnerId === selection.runnerId &&
    preview.executionHostId === selection.executionHostId &&
    (preview.packageVersions ?? "") === (selection.packageVersions ?? "") &&
    (preview.draftKey ?? "") === (selection.draftKey ?? "")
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
  runnerId: string;
  initialRunnerId: string | null;
  baseBranch: string;
  targetBranch: string;
  deliveryPolicy: DeliveryPolicy;
  executionPolicy: ExecutionPolicy;
  packageVersions?: Record<string, VersionChoice>;
}): Record<string, unknown> {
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
    launchRequest,
  };
}

function branchFallback(options: LaunchOptions): string {
  return (
    options.defaultBaseBranch ??
    options.defaultTargetBranch ??
    options.branches[0] ??
    ""
  );
}

async function launchOptionsErrorKey(response: Response): Promise<string> {
  const body = await readApiErrorBody(response);
  const reason = body?.details?.reason;

  return typeof reason === "string" && isIsolationLaunchReason(reason)
    ? taskLaunchReasonKey(taskLaunchPublicReason(body?.code, reason))
    : "optionsError";
}

function runnerLabel(runner: LaunchRunnerOption): string {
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

function LaunchSelect<T extends string>(props: {
  label: string;
  value: T;
  disabled?: boolean;
  options: Array<SelectOption<T>>;
  onChange: (value: T) => void;
}): ReactElement {
  return (
    <SelectField
      aria-label={props.label}
      disabled={props.disabled}
      options={props.options.map(({ id, label, disabled }) => ({
        value: id,
        label,
        disabled,
      }))}
      value={props.value}
      onChange={(value) => {
        const option = props.options.find((item) => item.id === value);

        if (option) props.onChange(option.id);
      }}
    />
  );
}

function policyChanged(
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
type BudgetField = keyof BudgetLimits;
type BudgetTextLimits = Partial<Record<BudgetField, string>>;
type BudgetTextAxis = Partial<Record<BudgetScope, BudgetTextLimits>>;

// Run/Task share the four token/failure fields; Tree adds wall-clock minutes.
const BUDGET_SCOPE_FIELDS: Record<BudgetScope, BudgetField[]> = {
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

function launchBudgetText(budget: BudgetAxis): BudgetTextAxis {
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
function editedLaunchBudget(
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

export function BudgetScopeFields(props: {
  scope: BudgetScope;
  heading: string;
  values: BudgetTextLimits;
  fieldLabels: Record<BudgetField, string>;
  fieldPlaceholders: Partial<Record<BudgetField, string>>;
  invalidLabel: string;
  onChange: (field: BudgetField, value: string) => void;
}): ReactElement {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-mono text-[9.5px] font-bold uppercase tracking-[0.06em] text-mute">
        {props.heading}
      </span>
      <div className="grid gap-2 md:grid-cols-2">
        {BUDGET_SCOPE_FIELDS[props.scope].map((field) => {
          const raw = props.values[field] ?? "";
          const invalid = isBudgetFieldInvalid(field, raw);

          return (
            <TextField
              key={field}
              errorMessage={invalid ? props.invalidLabel : undefined}
              id={`budget-${props.scope}-${field}`}
              inputMode="numeric"
              label={props.fieldLabels[field]}
              placeholder={props.fieldPlaceholders[field] ?? ""}
              size="sm"
              testId={`budget-${props.scope}-${field}`}
              value={raw}
              onChange={(value) => props.onChange(field, value)}
            />
          );
        })}
      </div>
    </div>
  );
}

type BoardLaunchDialog = Readonly<{
  props: LaunchPopoverProps;
  opener: HTMLButtonElement | null;
  board: HTMLElement | null;
}>;

const BoardLaunchContext = createContext<
  ((dialog: BoardLaunchDialog) => void) | null
>(null);

/** Board cards can change columns while admission is still being observed. */
export function BoardLaunchDialogs({
  children,
}: {
  children: ReactNode;
}): ReactElement {
  const [dialog, setDialog] = useState<BoardLaunchDialog | null>(null);
  const closing = useRef<BoardLaunchDialog | null>(null);

  const close = (): void => {
    closing.current = dialog;
    setDialog(null);
  };

  useEffect(() => {
    const closed = closing.current;

    if (dialog || !closed) return;
    closing.current = null;
    if (closed.opener?.isConnected) closed.opener.focus();
    else closed.board?.focus();
  }, [dialog]);

  return (
    <BoardLaunchContext.Provider value={setDialog}>
      {children}
      {dialog ? (
        <LaunchPopoverContent {...dialog.props} dismissBoardDialog={close} />
      ) : null}
    </BoardLaunchContext.Provider>
  );
}

function BoardLaunchTrigger({
  props,
  open,
}: {
  props: LaunchPopoverProps;
  open: (dialog: BoardLaunchDialog) => void;
}): ReactElement {
  const opener = useRef<HTMLButtonElement | null>(null);
  const intent = useTaskLaunchIntent(
    props.taskId,
    props.forceRelaunch ? "concurrent" : "ordinary",
  );
  const isClient = useIsClient();
  const tracking =
    intent.receipt !== null ||
    Boolean(intent.versionedReceipt) ||
    intent.uncertain;

  return (
    <LaunchPopoverTrigger
      {...props}
      buttonRef={opener}
      disabled={
        !isClient || intent.busy || (Boolean(props.disabledReason) && !tracking)
      }
      onOpen={() =>
        open({
          props,
          opener: opener.current,
          board: opener.current?.closest<HTMLElement>("[data-board]") ?? null,
        })
      }
    />
  );
}

export function LaunchPopover(props: LaunchPopoverProps): ReactElement {
  const open = useContext(BoardLaunchContext);

  return open ? (
    <BoardLaunchTrigger open={open} props={props} />
  ) : (
    <LaunchPopoverContent {...props} />
  );
}

function LaunchPopoverContent({
  taskId,
  label,
  disabledLabel,
  disabledReason,
  hasRuns = true,
  forceRelaunch = false,
  dismissBoardDialog,
}: LaunchPopoverProps & { dismissBoardDialog?: () => void }): ReactElement {
  const t = useTranslations("launch");
  const tRun = useTranslations("run");
  const tApiErrors = useTranslations("apiErrors");
  const isClient = useIsClient();
  const statusUnavailableMessage = t("admission.reason.statusUnavailable");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(Boolean(dismissBoardDialog));
  const [localBusy, setBusy] = useState(false);
  const intent = useTaskLaunchIntent(
    taskId,
    forceRelaunch ? "concurrent" : "ordinary",
  );
  const busy = localBusy || intent.busy;
  const [replacementDraft, setReplacement] = useState<{
    intentId: string;
    stateVersion: number;
    versioned?: boolean;
  } | null>(null);
  const replacement =
    replacementDraft &&
    (replacementDraft.versioned ? intent.versionedReceipt?.requestId === replacementDraft.intentId
      : intent.receipt?.intentId === replacementDraft.intentId)
      ? replacementDraft
      : null;
  const tracking =
    intent.uncertain || Boolean(intent.attempt) ||
    !replacement && (intent.receipt !== null || Boolean(intent.versionedReceipt));
  const [scheduleMode, setScheduleMode] = useState(false);
  const [scheduledLocalTime, setScheduledLocalTime] = useState("");
  const [scheduleTimezone, setScheduleTimezone] = useState(() =>
    getBrowserTimezone(),
  );
  const [scheduleDisambiguation, setScheduleDisambiguation] = useState<
    "earlier" | "later"
  >("earlier");
  const scheduleIdempotencyCache = useRef<Map<string, string>>(new Map());
  const schedulePreview = useMemo(() => {
    if (!scheduledLocalTime || !scheduleTimezone) return null;

    try {
      return describeScheduledLaunchTime({
        scheduledLocalTime,
        timezone: scheduleTimezone,
        disambiguation: scheduleDisambiguation,
      });
    } catch {
      return null;
    }
  }, [scheduledLocalTime, scheduleDisambiguation, scheduleTimezone]);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [extraHosts, setExtraHosts] = useState<{
    hosts: NonNullable<LaunchOptions["enrolledChoices"]>; nextCursor: string | null;
  } | null>(null);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const hostPageRequest = useRef<AbortController | null>(null);
  useEffect(() => () => hostPageRequest.current?.abort(), []);
  const [authorizedPublication, setAuthorizedPublication] = useState<
    string | null
  >(null);
  const [optionsErrorKey, setOptionsError] = useState<string | false>(false);
  const optionsError = Boolean(optionsErrorKey);
  const loadingOptions = open && options === null && !optionsError;
  const [previewSelection, setPreviewSelection] =
    useState<LaunchPreviewSelection | null>(null);
  const [previewRequestVersion, setPreviewRequestVersion] = useState(0);
  const [submittedSettingsToken, setSubmittedSettingsToken] = useState<
    string | null
  >(null);
  const [refreshedAfterConflict, setRefreshedAfterConflict] = useState(false);
  const [bindingChoices, setBindingChoices] = useState<Record<string, string>>(
    {},
  );
  const [savingBinding, setSavingBinding] = useState<string | null>(null);
  const [bindingFeedback, setBindingFeedback] = useState<
    Record<string, "saving" | "saved" | "failed" | "unknown">
  >({});
  const [flowId, setFlowId] = useState("");
  const [executionHostId, setExecutionHostId] = useState<string>();
  const [projectDefault, setProjectDefault] = useState<TaskLaunchPlacementPolicy>();
  const previewHostId = scheduleMode ? undefined : executionHostId;
  const [flowRunnerDraft, setFlowRunnerDraft] =
    useState<FlowRunnerDraft | null>(null);
  const draftKey = flowRunnerDraft ? JSON.stringify(flowRunnerDraft) : "";
  const closeLaunch = (): void => {
    hostPageRequest.current?.abort();
    setExtraHosts(null);
    setLoadingHosts(false);
    setFlowRunnerDraft(null);
    setBindingChoices({});
    setBindingFeedback({});
    setOptions(null);
    setPreviewSelection(null);
    setSubmittedSettingsToken(null);
    setRefreshedAfterConflict(false);
    setExecutionHostId(undefined);
    setScheduleMode(false);
    setScheduledLocalTime("");
    setScheduleTimezone(getBrowserTimezone());
    setScheduleDisambiguation("earlier");
    setError(null);
    scheduleIdempotencyCache.current.clear();
    setOpen(false);
    dismissBoardDialog?.();
  };
  const runnerId =
    flowRunnerDraft?.primaryRunnerId ?? options?.selectedRunnerId ?? "";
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
  // Budget axis raw text per scope/field (empty = unlimited). Kept as strings so
  // a half-typed / invalid value is rejected inline before it folds into the
  // policy; the prune step coerces to positive ints (NaN / ≤0 dropped).
  const [execBudget, setExecBudget] = useState<BudgetTextAxis>({});
  const [execBudgetOpen, setExecBudgetOpen] = useState(false);
  const [executionBaseline, setExecutionBaseline] =
    useState<ExecutionPolicy | null>(null);
  const [executionEdits, setExecutionEdits] = useState<
    ReadonlySet<
      | "preset"
      | "checks"
      | "humanGate"
      | "promotion"
      | "budget"
      | "autonomousCompletion"
    >
  >(new Set());
  const [budgetChanges, setBudgetChanges] = useState<BudgetTextAxis>({});
  // M39 Stream B (ADR-107): per-package version-adopt choice (default keep).
  const [packageVersions, setPackageVersions] = useState<
    Record<string, VersionChoice>
  >({});
  const [packageVersionsOpen, setPackageVersionsOpen] = useState(false);
  const [setupNotice, setSetupNotice] = useState<string | null>(null);
  const packagePreview = useMemo(() => {
    const entries = Object.entries(packageVersions)
      .filter(([, choice]) => choice === "try_once")
      .sort(([left], [right]) => left.localeCompare(right));

    return entries.length ? JSON.stringify(Object.fromEntries(entries)) : "";
  }, [packageVersions]);
  const hasPackageSetup = Object.values(packageVersions).some(
    (choice) => choice === "adopt" || choice === "cut_and_adopt",
  );
  const dialogId = useId();
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const disabled =
    !isClient || busy || pending || (Boolean(disabledReason) && !tracking);

  useEffect(() => {
    if (forceRelaunch || intent.receipt || intent.versionedReceipt || intent.attempt ||
      intent.errorReason === "launch_not_found") return;
    if (options?.activeVersionedLaunch) intent.observeLifecycle(options.activeVersionedLaunch);
    else if (options?.activeLaunch) intent.observe(options.activeLaunch);
  }, [
    forceRelaunch,
    options?.activeLaunch,
    options?.activeVersionedLaunch,
    intent.receipt,
    intent.versionedReceipt,
    intent.attempt,
    intent.errorReason,
    intent.observe,
    intent.observeLifecycle,
  ]);

  useEffect(() => {
    if (
      !open ||
      forceRelaunch ||
      intent.errorReason !== "launch_already_reserved"
    )
      return;
    const controller = new AbortController();

    // A competing launch may have committed since the original preview. Show
    // its actual admission basis rather than treating our losing click as accepted.
    void fetch(
      `/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`,
      { signal: controller.signal },
    )
      .then(async (response) => {
        if (!response.ok)
          throw new Error("Competing task launch status is unavailable");
        const payload = (await response.json()) as LaunchOptions;

        if (controller.signal.aborted) return;
        if (payload.activeVersionedLaunch) intent.observeLifecycle(payload.activeVersionedLaunch);
        else if (payload.activeLaunch) intent.observe(payload.activeLaunch);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(statusUnavailableMessage);
      });

    return () => controller.abort();
  }, [
    forceRelaunch,
    intent.errorReason,
    intent.observe,
    intent.observeLifecycle,
    open,
    statusUnavailableMessage,
    taskId,
  ]);

  useEffect(() => {
    if (!open || options || optionsError) return;

    const controller = new AbortController();

    fetch(`/api/runs/launch-options?taskId=${encodeURIComponent(taskId)}`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          const key = await launchOptionsErrorKey(res);

          if (!controller.signal.aborted) setOptionsError(key);

          return undefined;
        }

        return (await res.json()) as LaunchOptions;
      })
      .then((payload) => {
        if (payload === undefined || controller.signal.aborted) return;
        const fallback = branchFallback(payload);
        const base = payload.defaultBaseBranch ?? fallback;
        const target = payload.defaultTargetBranch ?? fallback;

        setOptions(payload);
        setProjectDefault(payload.placementV2);
        setFlowId(payload.selectedFlowId);
        setPreviewSelection({
          flowId: payload.selectedFlowId,
          runnerId: payload.selectedRunnerId ?? "",
        });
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
        setPackageVersions(
          Object.fromEntries(
            (payload.availablePackageVersions ?? []).map((v) => [
              v.packageInstallId,
              "keep" as VersionChoice,
            ]),
          ),
        );
        setPackageVersionsOpen(
          payload.availablePackageVersions.some((version) =>
            deriveInitialDisclosureState({
              hasNewerCut: version.newerVersionLabel !== null,
              hasUncutEdits: version.hasUncutEdits,
            }),
          ),
        );
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setOptionsError("optionsError");
      });

    return () => controller.abort();
  }, [open, options, taskId, previewRequestVersion]);

  useEffect(() => {
    if (
      !open ||
      !options ||
      launchPreviewMatches(previewSelection, {
        flowId,
        runnerId,
        executionHostId: previewHostId,
        packageVersions: packagePreview,
        draftKey,
      })
    )
      return;

    const controller = new AbortController();
    const query = new URLSearchParams({ taskId });

    if (flowId) query.set("flowId", flowId);
    if (previewHostId === "anyEligible") query.set("placement", "anyEligible");
    else if (previewHostId) query.set("executionHostId", previewHostId);
    if (packagePreview) query.set("packageVersions", packagePreview);

    const request = flowRunnerDraft
      ? fetch("/api/runs/launch-options", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            taskId,
            flowId,
            ...(previewHostId === "anyEligible" ? { placement: { kind: previewHostId } }
              : previewHostId ? { executionHostId: previewHostId } : {}),
            ...(packagePreview
              ? { packageVersions: JSON.parse(packagePreview) }
              : {}),
            flowRunnerDraft,
          }),
          signal: controller.signal,
        })
      : fetch(`/api/runs/launch-options?${query}`, {
          signal: controller.signal,
        });

    request
      .then(async (response) => {
        if (!response.ok) {
          const key = await launchOptionsErrorKey(response);

          if (!controller.signal.aborted) {
            if ([401, 403, 404].includes(response.status)) {
              hostPageRequest.current?.abort();
              hostPageRequest.current = null;
              setLoadingHosts(false);
              setExtraHosts(null);
              setOptions(null);
            }
            setOptionsError(key);
          }

          return undefined;
        }

        if (!flowRunnerDraft) return (await response.json()) as LaunchOptions;
        const result = (await response.json()) as {
          options: LaunchOptions;
          enabledFlowRevisionId: string | null;
        };

        return {
          ...result.options,
          enabledFlowRevisionId: result.enabledFlowRevisionId,
        };
      })
      .then((payload) => {
        if (payload === undefined || controller.signal.aborted) return;
        const resolvedRunnerId =
          flowRunnerDraft?.primaryRunnerId ?? payload.selectedRunnerId ?? "";

        if (!previewHostId) setProjectDefault(payload.placementV2);
        setOptions({
          ...payload,
          selectedFlowId: options.selectedFlowId,
          selectedRunnerId: flowRunnerDraft?.primaryRunnerId
            ? options.selectedRunnerId
            : payload.selectedRunnerId,
        });
        setPreviewSelection({
          flowId,
          runnerId: resolvedRunnerId,
          executionHostId: previewHostId,
          packageVersions: packagePreview,
          draftKey,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setOptionsError("optionsError");
      });

    return () => controller.abort();
  }, [
    open,
    options,
    previewSelection,
    flowId,
    runnerId,
    previewHostId,
    packagePreview,
    draftKey,
    flowRunnerDraft,
    taskId,
    previewRequestVersion,
  ]);

  useEffect(() => {
    const dialog = document
      .getElementById(`${dialogId}-title`)
      ?.closest<HTMLElement>('[role="dialog"]');

    if (open && dialog && !dialog.contains(document.activeElement))
      (
        dialog.querySelector<HTMLElement>(
          "button:not([disabled]),select:not([disabled]),input:not([disabled])",
        ) ?? dialog
      ).focus();
  }, [
    dialogId,
    open,
    tracking,
    loadingOptions,
    optionsError,
    intent.receipt?.state,
  ]);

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

  function onExecPresetChange(preset: ExecutionPreset): void {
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
  }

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

  // AC-UI-2: a non-numeric / negative token value blocks Create (positive ints
  // only; empty stays allowed). The hint below is informational only.
  const budgetInvalid = useMemo(
    () => budgetTextHasInvalid(execBudget),
    [execBudget],
  );
  // AC-UI-3: soft amber note when an unattended run carries no budget at all —
  // never disables Launch.
  const unattendedUnbounded =
    execPreset === "unattended" && budgetAxis === null;

  // A flowless task still saves the choice at launch after its selected Flow's
  // preview passes the same runner preflight as an ordinary launch.
  const unconfigured =
    options?.task.flowId === null ||
    options?.launchability.reason === "unconfigured";
  const runnerSlots =
    options?.runnerSlots ?? options?.consensusRunnerSlots ?? [];
  const previewPending =
    options !== null &&
    !launchPreviewMatches(previewSelection, {
      flowId,
      runnerId,
      executionHostId: previewHostId,
      packageVersions: packagePreview,
      draftKey,
    });
  const isolationSlots =
    !previewPending && !optionsError ? options?.isolation?.slots : undefined;
  const blockedIsolationSlot = isolationSlots?.find((slot) => !slot.eligible);
  const runnerTargetPending =
    previewSelection?.flowId !== flowId ||
    (previewSelection?.packageVersions ?? "") !== packagePreview;

  function chooseRunnerForLaunch(slotKey: string | null, value: string): void {
    const flowRevisionId = options?.selectedFlowRevisionId;

    if (!flowRevisionId) return;
    const existing =
      flowRunnerDraft?.flowRevisionId === flowRevisionId
        ? flowRunnerDraft
        : null;
    const slots = { ...existing?.slots };
    const primaryRunnerId =
      slotKey === null ? value : existing?.primaryRunnerId;

    if (slotKey !== null) {
      if (value) slots[slotKey] = value;
      else delete slots[slotKey];
    }
    setOptionsError(false);
    setFlowRunnerDraft(
      primaryRunnerId || Object.keys(slots).length
        ? {
            flowRevisionId,
            ...(primaryRunnerId ? { primaryRunnerId } : {}),
            ...(Object.keys(slots).length ? { slots } : {}),
          }
        : null,
    );
  }

  async function saveRunnerBinding(
    slot: FlowRunnerSlotPreview,
    mappedRunnerId: string,
  ): Promise<void> {
    const revisionId = options?.selectedFlowRevisionId;

    if (
      !options?.canConfigureRunnerBindings ||
      !revisionId ||
      busy ||
      pending ||
      savingBinding ||
      previewPending ||
      optionsError
    )
      return;

    const key = `${revisionId}:${slot.slotKey}`;

    if (
      mappedRunnerId === (slot.mappedRunnerId ?? "") &&
      bindingFeedback[key] !== "failed" &&
      bindingFeedback[key] !== "unknown"
    )
      return;

    setSavingBinding(key);
    setBindingChoices((current) => ({ ...current, [key]: mappedRunnerId }));
    setBindingFeedback((current) => ({ ...current, [key]: "saving" }));

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(options.task.projectSlug)}/flow-runner-remaps`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            flowRevisionId: revisionId,
            slotKey: slot.slotKey,
            mappedRunnerId: mappedRunnerId || null,
          }),
        },
      );

      if (!response.ok) {
        setBindingFeedback((current) => ({
          ...current,
          [key]: response.status >= 500 ? "unknown" : "failed",
        }));

        return;
      }
      const result = (await response.json()) as {
        remap?: {
          flowRevisionId: string;
          slotKey: string;
          mappedRunnerId: string | null;
        };
      };

      if (
        result.remap?.flowRevisionId !== revisionId ||
        result.remap.slotKey !== slot.slotKey ||
        result.remap.mappedRunnerId !== (mappedRunnerId || null)
      )
        throw new Error("Runner mapping receipt was not confirmed");
      setBindingFeedback((current) => ({ ...current, [key]: "saved" }));
      setPreviewSelection(null);
    } catch {
      setBindingFeedback((current) => ({ ...current, [key]: "unknown" }));
    } finally {
      setSavingBinding(null);
    }
  }

  async function checkRunnerBinding(
    slot: FlowRunnerSlotPreview,
    selected: string,
  ): Promise<void> {
    const revisionId = options?.selectedFlowRevisionId;

    if (!options?.canConfigureRunnerBindings || !revisionId || savingBinding)
      return;
    const key = `${revisionId}:${slot.slotKey}`;
    const query = new URLSearchParams({ flowRevisionId: revisionId });

    setSavingBinding(key);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(options.task.projectSlug)}/flow-runner-remaps?${query}`,
        { cache: "no-store" },
      );

      if (!response.ok) return;
      const { remaps } = (await response.json()) as {
        remaps: ReadonlyArray<{
          flowRevisionId: string;
          slotKey: string;
          mappedRunnerId: string | null;
          status: "Mapped" | "Pending";
        }>;
      };
      const confirmed = remaps.some(
        (row) =>
          row.flowRevisionId === revisionId &&
          row.slotKey === slot.slotKey &&
          row.status === (selected ? "Mapped" : "Pending") &&
          row.mappedRunnerId === (selected || null),
      );

      setBindingFeedback((current) => ({
        ...current,
        [key]: confirmed ? "saved" : "failed",
      }));
      setPreviewSelection(null);
    } catch {
      setBindingFeedback((current) => ({ ...current, [key]: "unknown" }));
    } finally {
      setSavingBinding(null);
    }
  }

  function retryPreview(): void {
    setRefreshedAfterConflict(true);
    setSubmittedSettingsToken(null);
    setOptionsError(false);
    setPreviewSelection(null);
    setPreviewRequestVersion((version) => version + 1);
  }

  async function applyPackageUpdate(
    pkg: AvailablePackageVersion,
  ): Promise<void> {
    if (!options || !options.canManagePackages || busy) return;
    const choice = packageVersions[pkg.packageInstallId];

    if (choice !== "adopt" && choice !== "cut_and_adopt") return;
    setBusy(true);
    setSetupNotice(null);
    setError(null);
    try {
      if (choice === "adopt" && !pkg.newerCutInstallId) {
        setError(t("admission.setupFailed"));

        return;
      }
      const response = await fetch(
        choice === "adopt"
          ? `/api/projects/${encodeURIComponent(options.task.projectSlug)}/packages/${encodeURIComponent(pkg.attachmentId)}/upgrade`
          : `/api/studio/local-packages/${encodeURIComponent(pkg.localPackageId)}/cut-version`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            choice === "adopt"
              ? { packageInstallId: pkg.newerCutInstallId }
              : { adoptInProjectIds: [options.task.projectId] },
          ),
        },
      );
      const payload = (await response.json()) as {
        adoptions?: Array<{ projectId: string; status: string }>;
      };

      if (!response.ok)
        setError(
          t(
            response.status === 403
              ? "admission.packageForbidden"
              : response.status === 409
                ? "admission.packageConflict"
                : "admission.setupFailed",
          ),
        );
      else if (
        choice === "cut_and_adopt" &&
        !payload.adoptions?.some(
          (adoption) =>
            adoption.projectId === options.task.projectId &&
            adoption.status === "adopted",
        )
      )
        setError(t("admission.setupPartial"));
      else setSetupNotice(t("admission.setupApplied"));
    } catch {
      setError(t("admission.setupUnknown"));
    } finally {
      // A cut can persist even if its adoption or response fails. Re-read the
      // real pin/options; never automatically repeat a cut or start execution.
      setPackageVersions((current) => ({
        ...current,
        [pkg.packageInstallId]: "keep",
      }));
      retryPreview();
      setBusy(false);
    }
  }

  async function launch(): Promise<void> {
    if (
      !options ||
      !effectiveLaunchVerdict(options, forceRelaunch).launchable ||
      previewPending ||
      blockedIsolationSlot ||
      (options.flowPublicationRequired && !allowFlowPublication) ||
      (execCompletion && !options.autonomousCompletionAvailable) ||
      savingBinding !== null ||
      optionsError
    )
      return;
    if (
      Object.values(packageVersions).some(
        (choice) => choice === "adopt" || choice === "cut_and_adopt",
      )
    )
      return;
    const selection = buildLaunchBody({
      taskId,
      flowId,
      runnerId: "",
      initialRunnerId: null,
      baseBranch,
      targetBranch,
      deliveryPolicy: currentPolicy,
      executionPolicy: currentExecutionPolicy,
      packageVersions,
    });
    const endpoint = replacement
      ? `/api/task-launch-intents/${encodeURIComponent(replacement.intentId)}/replace`
      : forceRelaunch
        ? "/api/task-launch-intents/concurrent"
        : "/api/task-launch-intents";

    const placement = options.placementV2;
    setRefreshedAfterConflict(false);
    setSubmittedSettingsToken(options.settingsToken);
    await intent.submit(endpoint, {
      ...selection,
      ...(placement ? { placement } : executionHostId ? { executionHostId } : {}),
      ...(flowRunnerDraft ? { flowRunnerDraft } : {}),
      ...(allowFlowPublication ? { allowFlowPublication } : {}),
      expectedTaskRevision: options.task.revision,
      expectedSettingsToken: options.settingsToken,
      autoPromote: currentPolicy.trigger === "auto_on_ready",
      ...(replacement
        ? { expectedStateVersion: replacement.stateVersion }
        : {}),
    }, placement ? TASK_LAUNCH_V2_MEDIA_TYPE : undefined);
  }

  async function scheduleLaunch(): Promise<void> {
    if (
      !options ||
      !scheduledLocalTime ||
      !schedulePreview ||
      flowRunnerDraft ||
      options.flowPublicationRequired
    )
      return;
    if (
      !effectiveLaunchVerdict(options, forceRelaunch).launchable ||
      previewPending ||
      blockedIsolationSlot ||
      savingBinding !== null ||
      optionsError
    ) {
      return;
    }

    setBusy(true);
    setError(null);

    try {
      const scheduledLaunchBody = buildScheduledLaunchBody({
        taskId,
        flowId,
        runnerId,
        initialRunnerId: options.selectedRunnerId,
        baseBranch,
        targetBranch,
        deliveryPolicy: currentPolicy,
        executionPolicy: currentExecutionPolicy,
        packageVersions,
        scheduledLocalTime,
        timezone: scheduleTimezone,
        disambiguation: scheduleDisambiguation,
        isAmbiguous: schedulePreview.isAmbiguous,
      });
      const idempotencyKey = stableDraftIdempotencyKey(
        scheduledLaunchBody,
        scheduleIdempotencyCache.current,
      );
      const response = await fetch(
        `/api/projects/${encodeURIComponent(options.task.projectSlug)}/scheduled-launches`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": idempotencyKey,
          },
          body: JSON.stringify(scheduledLaunchBody),
        },
      );

      scheduleUiDebug("launch-popover", "scheduleSubmit", {
        taskId,
        timezone: scheduleTimezone,
        isAmbiguous: schedulePreview.isAmbiguous,
        status: response.status,
      });

      if (!response.ok) {
        let code: string | null = null;

        try {
          const payload = (await response.json()) as {
            error?: { code?: unknown };
          };

          if (typeof payload?.error?.code === "string") {
            code = payload.error.code;
          }
        } catch {
          code = null;
        }
        setError(
          code && KNOWN_API_ERROR_CODES.has(code)
            ? tApiErrors(code)
            : t("scheduleError"),
        );

        return;
      }

      closeLaunch();
      startTransition(() => router.refresh());
    } catch {
      setError(t("scheduleError"));
    } finally {
      setBusy(false);
    }
  }

  const fieldLabelClass =
    "font-mono text-[9.5px] font-bold uppercase tracking-[0.06em] text-mute";
  const defaultPolicy = options?.deliveryPolicyDefault;
  const flowOptions: Array<SelectOption<string>> =
    options?.flows.map((flow) => ({
      id: flow.id,
      disabled: !flow.enabled,
      label: flow.name,
    })) ?? [];
  const runnerOptions: Array<SelectOption<string>> =
    options?.runners.map((runner) => ({
      id: runner.id,
      disabled: !runner.enabled || (!options.placementV2 && runner.readinessStatus !== "Ready"),
      label: runnerLabel(runner),
    })) ?? [];
  const runnerResolutionWarnings = options
    ? launchRunnerResolutionWarnings(options, runnerId)
    : [];
  const branchOptions: Array<SelectOption<string>> = (() => {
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
  })();
  const enrolledChoices = [...new Map([...(options?.enrolledChoices ?? []), ...(extraHosts?.hosts ?? [])]
    .map((host) => [host.id, host])).values()];
  const assignedId = intent.versionedReceipt?.kind === "bound" ? intent.versionedReceipt.actualExecutionHostId : null;
  const assignedName = assignedId
    ? [options?.assignedHost, options?.selectedHostRunner, ...enrolledChoices]
      .find((host) => host?.id === assignedId)?.displayName
    : undefined;
  const moreHostCursor = extraHosts ? extraHosts.nextCursor : options?.enrolledChoicesCursor;
  async function loadMoreHosts(): Promise<void> {
    if (!moreHostCursor || loadingHosts) return;
    hostPageRequest.current?.abort();
    const controller = new AbortController();
    hostPageRequest.current = controller;
    setLoadingHosts(true);
    setError(null);
    try {
      const query = new URLSearchParams({ taskId, cursor: moreHostCursor });
      const response = await fetch(`/api/task-launch-intents/hosts?${query}`, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) {
        if ([401, 403, 404].includes(response.status) && !controller.signal.aborted) {
          setExtraHosts(null);
          setOptions(null);
          setOptionsError("executionHostPageUnavailable");
          return;
        }
        throw new Error("Supervisor choices could not be refreshed");
      }
      const page: NonNullable<typeof extraHosts> = await response.json();
      if (!controller.signal.aborted)
        setExtraHosts((current) => ({ hosts: [...(current?.hosts ?? []), ...page.hosts], nextCursor: page.nextCursor }));
    } catch {
      if (!controller.signal.aborted) setError(t("executionHostPageUnavailable"));
    } finally {
      if (hostPageRequest.current === controller) {
        hostPageRequest.current = null;
        setLoadingHosts(false);
      }
    }
  }
  const defaultHostId = projectDefault?.kind === "pinned"
    ? projectDefault.executionHostId : options?.executionHostOptions?.defaultExecutionHostId;
  const defaultHost = defaultHostId && [options?.selectedHostRunner, ...enrolledChoices, ...(options?.executionHostOptions?.hosts ?? [])]
    .find((host) => host?.id === defaultHostId);
  const automaticDefault = projectDefault?.kind === "anyEligible";
  const hostOptions: Array<SelectOption<string>> = options?.executionHostOptions || options?.placementV2 || enrolledChoices.length
    ? [
        {
          id: "default",
          label: automaticDefault
            ? t("executionHostAutomatic") : defaultHost
            ? t("executionHostDefaultNamed", { name: defaultHost.displayName })
            : t("executionHostDefault"),
        },
        ...(!automaticDefault && (enrolledChoices.length || options?.placementV2)
          ? [{ id: "anyEligible", label: t("executionHostAutomatic") }] : []),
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
  const strategyOptions: Array<SelectOption<DeliveryPolicyStrategy>> = [
    { id: "merge", label: t("strategyMerge") },
    { id: "rebase_merge", label: t("strategyRebaseMerge") },
    { id: "pull_request", label: t("strategyPullRequest") },
    { id: "ai_rebase_merge", label: t("strategyAiRebaseMerge") },
    { id: "publish_branch", label: t("strategyPublishBranch") },
  ];
  const pushOptions: Array<SelectOption<DeliveryPolicyPush>> = [
    { id: "never", label: t("pushNever") },
    { id: "on_success", label: t("pushOnSuccess") },
  ];
  const triggerOptions: Array<SelectOption<DeliveryPolicyTrigger>> = [
    { id: "manual", label: t("triggerManual") },
    { id: "auto_on_ready", label: t("triggerAutoOnReady") },
  ];
  const execPresetOptions: Array<SelectOption<ExecutionPreset>> = [
    { id: "supervised", label: t("execPresetSupervised") },
    { id: "assisted", label: t("execPresetAssisted") },
    { id: "unattended", label: t("execPresetUnattended") },
  ];
  const execLocks = blindShipLockedOptions({
    checks: execChecks,
    humanGate: execHumanGate,
    promotion: execPromotion,
    autonomousCompletion: execCompletion ? "evidence_gated" : "off",
  });
  const execChecksOptions: Array<SelectOption<CheckStrictness>> = [
    { id: "strict", label: t("execChecksStrict") },
    {
      id: "advisory",
      label: t("execChecksAdvisory"),
      disabled: execLocks.relaxedChecksDisabled,
    },
    {
      id: "skip",
      label: t("execChecksSkip"),
      disabled: execLocks.relaxedChecksDisabled,
    },
  ];
  const execHumanGateOptions: Array<SelectOption<HumanGateAutonomy>> = [
    { id: "stop", label: t("execHumanGateStop") },
    {
      id: "auto_pass",
      label: t("execHumanGateAutoPass"),
      disabled: execLocks.autoPassDisabled,
    },
  ];
  const execPromotionOptions: Array<SelectOption<PromotionTrigger>> = [
    { id: "manual", label: t("execPromotionManual") },
    {
      id: "auto_on_ready",
      label: t("execPromotionAuto"),
      disabled: execLocks.autoPromoteDisabled,
    },
  ];
  const defaultExec = options
    ? expandExecutionPolicy(options.executionPolicyDefault)
    : null;
  const execChanged =
    defaultExec !== null &&
    (execPreset !== defaultExec.preset ||
      execChecks !== defaultExec.checks ||
      execHumanGate !== defaultExec.humanGate ||
      execPromotion !== defaultExec.promotion);
  const execGuardActive =
    execLocks.relaxedChecksDisabled ||
    execLocks.autoPassDisabled ||
    execLocks.autoPromoteDisabled;
  const showOverride =
    options !== null &&
    defaultPolicy !== undefined &&
    (flowId !== options.selectedFlowId ||
      runnerId !== (options.selectedRunnerId ?? "") ||
      baseBranch !== (options.defaultBaseBranch ?? branchFallback(options)) ||
      targetBranch !==
        (options.defaultTargetBranch ?? branchFallback(options)) ||
      policyChanged(currentPolicy, defaultPolicy));
  // ADR-119: in force-relaunch mode the create gate reads the `relaunch` verdict
  // (busy → launchable) instead of `launchability`; the busy/pending terms below
  // are the popover's own submit-in-flight flags, left untouched.
  const launchVerdict = options
    ? effectiveLaunchVerdict(options, forceRelaunch)
    : null;
  const publicationSelection = options?.flowPublicationRequired
    ? JSON.stringify([
        options.selectedFlowRevisionId,
        options.settingsToken,
        targetBranch,
      ])
    : null;
  const allowFlowPublication =
    publicationSelection !== null &&
    publicationSelection === authorizedPublication;
  const waitForSource = Boolean(
    options?.placementV2 &&
    options.branchesUnavailable &&
    baseBranch &&
    baseBranch === options.defaultBaseBranch &&
    targetBranch === options.defaultTargetBranch,
  );
  const settingsStale =
    intent.errorReason === "launch_settings_changed" &&
    Boolean(options?.settingsToken) &&
    submittedSettingsToken === options?.settingsToken &&
    !refreshedAfterConflict;
  const createDisabled =
    busy ||
    pending ||
    loadingOptions ||
    optionsError ||
    settingsStale ||
    Boolean(intent.attempt) ||
    intent.errorReason === "launch_storage_unavailable" ||
    !launchVerdict?.launchable ||
    (options?.flowPublicationRequired && !allowFlowPublication) ||
    (execCompletion && !options?.autonomousCompletionAvailable) ||
    previewPending ||
    Boolean(blockedIsolationSlot) ||
    savingBinding !== null ||
    !flowId ||
    !baseBranch ||
    (!waitForSource && !options?.branches.includes(baseBranch)) ||
    hasPackageSetup ||
    budgetInvalid;
  const scheduleDisabled =
    createDisabled ||
    waitForSource ||
    schedulePreview === null ||
    isOneTimeScheduleInPast(schedulePreview) ||
    flowRunnerDraft !== null ||
    options?.flowPublicationRequired;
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
  const launchUnavailableReason =
    launchVerdict && !launchVerdict.launchable
      ? launchVerdictReasonMessage(launchVerdict, (key) => t(key))
      : "";

  function onBudgetChange(
    scope: BudgetScope,
    field: BudgetField,
    value: string,
  ): void {
    setExecBudget((prev) => ({
      ...prev,
      [scope]: { ...(prev[scope] ?? {}), [field]: value },
    }));
    setBudgetChanges((prev) => ({
      ...prev,
      [scope]: { ...(prev[scope] ?? {}), [field]: value },
    }));
    setExecutionEdits((current) => new Set([...current, "budget"]));
  }

  return (
    <>
      {dismissBoardDialog ? null : (
        <LaunchPopoverTrigger
          buttonRef={openerRef}
          disabled={disabled}
          disabledLabel={disabledLabel}
          disabledReason={disabledReason}
          error={error}
          forceRelaunch={forceRelaunch}
          label={label}
          onOpen={() => {
            if (!options) setOptionsError(false);
            setOpen(true);
          }}
        />
      )}

      <ModalSurface
        autoFocusClose
        busy={busy || pending}
        closeLabel={t("close")}
        isOpen={open}
        size="xl"
        testId="task-launch-dialog"
        title={t(hasRuns ? "title" : "titleFirst")}
        titleId={`${dialogId}-title`}
        onClose={closeLaunch}
      >
        <div className="mb-4 space-y-1 text-xs text-mute">
          <p className="font-mono">
            {publishesBranch
              ? t("publishBranchSummary", { base: baseBranch || "-" })
              : t("summary", {
                  branch: targetBranch || "-",
                  base: baseBranch || "-",
                })}
          </p>
          {!forceRelaunch ? <p>{t("taskSettingsScope")}</p> : null}
        </div>
        {intent.conflict ? (
          <p
            className="mb-3 rounded-md border border-amber-line bg-amber-soft p-3 text-sm"
            role="alert"
          >
            {t("admission.conflictNotAccepted")}{" "}
            {t(`admission.existingBasis.${intent.conflict.basis}`)}{" "}
            {intent.conflict.runId ? (
              <a
                className="underline"
                href={`/runs/${encodeURIComponent(intent.conflict.runId)}`}
              >
                {t("admission.openExistingRun")}
              </a>
            ) : intent.conflict.intentId ? (
              <Button
                disabled={busy}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => void intent.inspectConflict()}
              >
                {t("admission.inspectExistingLaunch")}
              </Button>
            ) : null}
          </p>
        ) : null}
        {tracking && intent.versionedReceipt ? (
          <VersionedTaskLaunchStatus
            assignedName={assignedName}
            busy={busy}
            intent={intent}
            open={open}
            receipt={intent.versionedReceipt}
            onReplace={(receipt) => {
              setReplacement({ intentId: receipt.requestId, stateVersion: receipt.stateVersion, versioned: true });
              if ("placement" in receipt) setExecutionHostId(receipt.placement.kind === "pinned"
                ? receipt.placement.executionHostId : "anyEligible");
              setOptions(null);
              setOptionsError(false);
            }}
            onReset={() => { intent.clearCompleted(); setOptions(null); }}
          />
        ) : tracking ? (
          <TaskLaunchIntentStatus
            busy={intent.busy}
            errorReason={intent.errorReason}
            receipt={intent.receipt}
            uncertain={intent.uncertain}
            onCancel={async () => {
              if (!intent.receipt) return;
              await intent.submit(
                `/api/task-launch-intents/${encodeURIComponent(intent.receipt.intentId)}/cancel`,
                {
                  expectedStateVersion: intent.receipt.stateVersion,
                },
              );
            }}
            onNewLaunch={() => {
              intent.clearCompleted();
              setOptions(null);
              setOptionsError(false);
            }}
            onRefresh={intent.refresh}
            onReplace={() => {
              if (!intent.receipt) return;
              setReplacement({
                intentId: intent.receipt.intentId,
                stateVersion: intent.receipt.stateVersion,
              });
              setOptions(null);
              setOptionsError(false);
            }}
            onRetryRequest={intent.retryRequest}
          />
        ) : loadingOptions ? (
          <p className="font-mono text-[12px] text-mute">{t("loading")}</p>
        ) : optionsError && !options ? (
          <div
            aria-live="polite"
            className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-danger bg-danger-soft px-3 py-2 font-mono text-[12px] text-danger"
            role="alert"
          >
            <p className="m-0">{t(optionsErrorKey || "optionsError")}</p>
            <Button
              isDisabled={busy || pending}
              size="sm"
              type="button"
              variant="secondary"
              onClick={retryPreview}
            >
              <ArrowPathIcon aria-hidden="true" className="size-4" />
              {t("retryOptions")}
            </Button>
          </div>
        ) : options ? (
          <fieldset
            className="flex min-w-0 flex-col gap-4"
            disabled={busy || Boolean(intent.attempt)}
          >
            <p
              className="rounded-md border border-line-soft bg-ivory/50 px-3 py-2 text-sm text-ink-2"
              role="note"
            >
              {t(
                options.qualification?.freshness === "current" &&
                  options.qualification.decision === "ready"
                  ? "admission.triageAccepted"
                  : options.qualification?.freshness === "stale"
                    ? "admission.triageStale"
                    : options.qualification?.decision &&
                        options.qualification.decision !== "ready"
                      ? "admission.triageNegative"
                      : options.qualification?.sourceFailure ||
                          options.qualification?.candidate
                            ?.publicationReason ===
                            "qualification_source_failed"
                        ? "admission.triageFailed"
                        : "admission.triageMissing",
              )}
            </p>
            {options.qualification?.sourceFailure ? (
              <TaskQualificationSourceFailureNotice
                failure={options.qualification.sourceFailure}
              />
            ) : null}
            {replacement ? (
              <p role="note">
                {t("admission.replaceHint")}{" "}
                {t("admission.replacementRevision", {
                  previous:
                    intent.receipt?.taskRevision ?? options.task.revision,
                  current: options.task.revision,
                })}
              </p>
            ) : null}
            {options.enforcementRefusal ? (
              <TaskEnforcementRefusalNotice
                refusal={options.enforcementRefusal}
              />
            ) : intent.errorReason === "flow_settings_enforcement_refused" &&
              intent.enforcementRefusal ? (
              <TaskEnforcementRefusalNotice
                refusal={intent.enforcementRefusal}
              />
            ) : intent.errorReason &&
              !(
                intent.errorReason === "launch_settings_changed" &&
                refreshedAfterConflict
              ) ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] text-danger">
                <p className="m-0" role="alert">
                  {t(taskLaunchReasonKey(intent.errorReason))}
                </p>
                {settingsStale ? (
                  <Button
                    isDisabled={busy || pending}
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={retryPreview}
                  >
                    <ArrowPathIcon aria-hidden="true" className="size-4" />
                    {t("refreshPreview")}
                  </Button>
                ) : null}
              </div>
            ) : null}
            <LaunchIsolationPreview
              headingId={`${dialogId}-isolation`}
              isolation={
                !previewPending && !optionsError ? options.isolation : null
              }
              slotsMeta={runnerSlots.map(({ slotKey, label }) => ({
                slotKey,
                label,
              }))}
            />
            {!previewPending &&
            !optionsError &&
            options.isolation?.slots.some(
              (slot) => !slot.eligible && slot.action === "choose_host",
            ) &&
            hostOptions.length <= 1 ? (
              <p className="text-xs text-mute" role="note">
                {t("executionHostUnavailableHint")}
              </p>
            ) : null}
            {previewPending && !optionsError ? (
              <p role="status">{t("loading")}</p>
            ) : null}
            {optionsError || options.branchesUnavailable ? (
              <div
                className={
                  optionsError
                    ? "flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] text-danger"
                    : "flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-attention/40 bg-attention-soft px-3 py-2 text-[12px] text-ink"
                }
                role={!optionsError && waitForSource ? "status" : "alert"}
              >
                <p className="m-0">
                  {t(
                    optionsErrorKey ||
                      (waitForSource ? "waitForSource" : "branchesUnavailable"),
                  )}
                </p>
                <Button
                  isDisabled={busy || pending || savingBinding !== null}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={retryPreview}
                >
                  <ArrowPathIcon aria-hidden="true" className="size-4" />
                  {t(optionsError ? "retryOptions" : "retryBranches")}
                </Button>
              </div>
            ) : null}
            {!launchVerdict?.launchable ? (
              <p className="rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] text-amber">
                {unconfigured
                  ? t("unconfiguredHint")
                  : t("disabledReason", {
                      reason: launchUnavailableReason,
                    })}
              </p>
            ) : null}

            <div className="grid gap-3 md:grid-cols-2">
              {hostOptions.length > 1 && !scheduleMode ? (
                <div className="flex min-w-0 flex-col gap-1">
                  <span className={fieldLabelClass}>{t("executionHost")}</span>
                  <LaunchSelect
                    disabled={busy || pending || savingBinding !== null}
                    label={t("executionHost")}
                    options={hostOptions}
                    value={automaticDefault && executionHostId === "anyEligible" ? "default" : executionHostId ?? "default"}
                    onChange={(value) => {
                      setOptionsError(false);
                      setExecutionHostId(
                        value === "default" ? undefined : value,
                      );
                    }}
                  />
                  {!previewPending && !optionsError && options.selectedHostRunner ? <p className="text-sm text-mute" role="status">
                    {options.selectedHostRunner.runnerId ? (
                      <strong className="block break-all">
                        {t("stageDAffectedRunner", { runner: options.selectedHostRunner.runnerId })}
                      </strong>
                    ) : null}
                    {t(`stageDWait.${options.selectedHostRunner.readiness}`)}
                  </p> : null}
                  {moreHostCursor ? <Button type="button" size="sm" variant="secondary" disabled={busy || loadingHosts}
                    onClick={() => void loadMoreHosts()}>{t("executionHostMore")}</Button> : null}
                </div>
              ) : null}
              <div className="flex flex-col gap-1">
                <span className={fieldLabelClass}>
                  {t("flow")}
                  {flowId !== options.selectedFlowId ? (
                    <b className="ml-2 text-amber">{t("override")}</b>
                  ) : null}
                </span>
                <LaunchSelect
                  disabled={busy || pending || savingBinding !== null}
                  label={t("flow")}
                  options={flowOptions}
                  value={flowId}
                  onChange={(value) => {
                    setOptionsError(false);
                    setFlowRunnerDraft(null);
                    setFlowId(value);
                  }}
                />
                {options.selectedFlowRevisionId ? (
                  <span className="break-all font-mono text-[10px] text-mute">
                    {t("selectedFlowRevision", {
                      revision: options.selectedFlowRevisionId,
                    })}
                  </span>
                ) : null}
              </div>

              {options.runners.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className={fieldLabelClass}>
                    {t("runnerModel")} · {t("thisLaunch")}
                    {runnerId !== (options.selectedRunnerId ?? "") ? (
                      <b className="ml-2 text-amber">{t("override")}</b>
                    ) : null}
                  </span>
                  <LaunchSelect
                    disabled={
                      busy ||
                      pending ||
                      savingBinding !== null ||
                      runnerTargetPending
                    }
                    label={t("runnerModel")}
                    options={runnerOptions}
                    value={runnerId}
                    onChange={(value) => {
                      setOptionsError(false);
                      chooseRunnerForLaunch(
                        null,
                        value === options.selectedRunnerId ? "" : value,
                      );
                    }}
                  />
                  <span className="font-mono text-[10px] text-mute">
                    {t("pinnedModel", {
                      model:
                        options.runners.find((r) => r.id === runnerId)
                          ?.pinnedModel.model ?? "-",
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
                  onClick={() => {
                    setFlowRunnerDraft(null);
                    setOptionsError(false);
                  }}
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
                      revision:
                        options.enabledFlowRevisionId?.slice(0, 12) ?? "—",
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
                          ? t("runnerSlotUnresolved", {
                              role: slot.label,
                            })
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
                            label={t("runnerDraftSlot", {
                              role: slot.label,
                            })}
                            options={[
                              {
                                id: "",
                                label: t("runnerDraftInherit"),
                              },
                              ...runnerOptions.filter(
                                (option) => option.id !== "",
                              ),
                            ]}
                            value={flowRunnerDraft?.slots?.[slot.slotKey] ?? ""}
                            onChange={(value) =>
                              chooseRunnerForLaunch(slot.slotKey, value)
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
                                {t("runnerBindingRunner", {
                                  role: slot.label,
                                })}
                              </span>
                              <LaunchSelect
                                disabled={
                                  busy ||
                                  pending ||
                                  savingBinding !== null ||
                                  previewPending ||
                                  optionsError
                                }
                                label={t("runnerBindingRunner", {
                                  role: slot.label,
                                })}
                                options={[
                                  {
                                    id: "",
                                    label: t("runnerBindingClear"),
                                  },
                                  ...options.runners
                                    .filter(
                                      (runner) =>
                                        runner.enabled &&
                                        (Boolean(options.placementV2) || runner.readinessStatus === "Ready"),
                                    )
                                    .map((runner) => ({
                                      id: runner.id,
                                      label: runnerLabel(runner),
                                    })),
                                ]}
                                value={choice}
                                onChange={(value) =>
                                  setBindingChoices((current) => ({
                                    ...current,
                                    [bindingKey]: value,
                                  }))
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
                              onClick={() =>
                                void saveRunnerBinding(slot, choice)
                              }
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
                        {rowFeedback === "failed" ||
                        rowFeedback === "unknown" ? (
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
                                  ? void checkRunnerBinding(slot, choice)
                                  : void saveRunnerBinding(slot, choice)
                              }
                            >
                              <ArrowPathIcon
                                aria-hidden="true"
                                className="size-3"
                              />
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

            <details
              className="rounded-[10px] border border-line-soft bg-ivory/50 p-3"
              data-testid="launch-advanced-options"
            >
              <summary className="cursor-pointer font-mono text-[11px] font-semibold text-mute hover:text-ink">
                {t("advanced")}
              </summary>
              <div className="mt-3 grid gap-3 md:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <span className={fieldLabelClass}>
                    {tRun("baseBranch")}
                    {baseBranch !==
                    (options.defaultBaseBranch ?? branchFallback(options)) ? (
                      <b className="ml-2 text-amber">{t("override")}</b>
                    ) : null}
                  </span>
                  <LaunchSelect
                    label={tRun("baseBranch")}
                    options={branchOptions}
                    disabled={options.branchesUnavailable}
                    value={
                      options.branches.includes(baseBranch) || waitForSource
                        ? baseBranch
                        : ""
                    }
                    onChange={setBaseBranch}
                  />
                </div>
                {!publishesBranch ? (
                  <div className="flex flex-col gap-1">
                    <span className={fieldLabelClass}>
                      {tRun("targetBranch")}
                      {targetBranch !==
                      (options.defaultTargetBranch ??
                        branchFallback(options)) ? (
                        <b className="ml-2 text-amber">{t("override")}</b>
                      ) : null}
                    </span>
                    <LaunchSelect
                      label={tRun("targetBranch")}
                      options={branchOptions}
                      disabled={options.branchesUnavailable}
                      value={
                        options.branches.includes(targetBranch) || waitForSource
                          ? targetBranch
                          : ""
                      }
                      onChange={setTargetBranch}
                    />
                  </div>
                ) : null}
              </div>

              {runnerResolutionWarnings.length > 0 ? (
                <div
                  className="flex gap-2 rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-amber"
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

              {options.availablePackageVersions.length > 0 ? (
                <details
                  className="rounded-[10px] border border-amber-line bg-amber-soft/40 p-3"
                  data-testid="launch-package-versions"
                  open={packageVersionsOpen}
                  onToggle={(event) =>
                    setPackageVersionsOpen(event.currentTarget.open)
                  }
                >
                  <summary className="mb-1 flex cursor-pointer items-center justify-between gap-3">
                    <h3 className="text-[13px] font-semibold text-ink">
                      {t("packageVersions")}
                    </h3>
                    {Object.values(packageVersions).some(
                      (v) => v !== "keep",
                    ) ? (
                      <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-amber">
                        {t("override")}
                      </span>
                    ) : null}
                  </summary>
                  <p className="mb-2 font-mono text-[10px] text-mute">
                    {t("packageVersionsHint")}
                  </p>
                  <div className="flex flex-col gap-3">
                    {options.availablePackageVersions.map((pkg) => (
                      <div
                        key={pkg.packageInstallId}
                        className="flex flex-col gap-1"
                      >
                        <span className={fieldLabelClass}>
                          {pkg.localPackageName}
                          <span className="ml-2 font-normal normal-case text-mute">
                            {pkg.newerVersionLabel
                              ? t("packageVersionNewer", {
                                  current: pkg.currentVersionLabel,
                                  next: pkg.newerVersionLabel,
                                })
                              : t("packageVersionUncut", {
                                  current: pkg.currentVersionLabel,
                                })}
                          </span>
                        </span>
                        <LaunchSelect
                          label={pkg.localPackageName}
                          options={pkg.offeredOptions.map((opt) => ({
                            id: opt,
                            disabled:
                              (opt === "adopt" && !options.canManagePackages) ||
                              (opt === "cut_and_adopt" &&
                                !options.canCutPackages),
                            label: t(`packageVersionOption.${opt}`),
                          }))}
                          value={
                            packageVersions[pkg.packageInstallId] ?? "keep"
                          }
                          onChange={(value: VersionChoice) => {
                            setOptionsError(false);
                            setFlowRunnerDraft(null);
                            setPackageVersions((prev) => ({
                              ...prev,
                              [pkg.packageInstallId]: value,
                            }));
                          }}
                        />
                        {packageVersions[pkg.packageInstallId] === "adopt" ||
                        packageVersions[pkg.packageInstallId] ===
                          "cut_and_adopt" ? (
                          <div className="flex flex-col gap-2">
                            <p role="note">{t("admission.setupRequired")}</p>
                            <Button
                              isDisabled={
                                busy ||
                                (packageVersions[pkg.packageInstallId] ===
                                "cut_and_adopt"
                                  ? !options.canCutPackages
                                  : !options.canManagePackages)
                              }
                              size="sm"
                              type="button"
                              variant="secondary"
                              onClick={() => void applyPackageUpdate(pkg)}
                            >
                              {t("admission.applyPackage")}
                            </Button>
                          </div>
                        ) : null}
                        {packageVersions[pkg.packageInstallId] ===
                        "try_once" ? (
                          <span className="font-mono text-[10px] text-mute">
                            {t("packageVersionTryOnceHint")}
                          </span>
                        ) : null}
                      </div>
                    ))}
                    {setupNotice ? <p role="status">{setupNotice}</p> : null}
                  </div>
                </details>
              ) : null}

              <div className="rounded-[10px] border border-line-soft bg-ivory/50 p-3">
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h3 className="text-[13px] font-semibold text-ink">
                    {t("deliveryPolicy")}
                  </h3>
                  {defaultPolicy &&
                  policyChanged(currentPolicy, defaultPolicy) ? (
                    <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-[2px] font-mono text-[10px] font-bold uppercase tracking-[0.06em] text-amber">
                      {t("override")}
                    </span>
                  ) : null}
                </div>
                <div className="grid gap-3 md:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <span className={fieldLabelClass}>{t("strategy")}</span>
                    <LaunchSelect
                      label={t("strategy")}
                      options={strategyOptions}
                      value={policyStrategy}
                      onChange={setPolicyStrategy}
                    />
                  </div>
                  {!publishesBranch ? (
                    <>
                      <div className="flex flex-col gap-1">
                        <span className={fieldLabelClass}>{t("push")}</span>
                        <LaunchSelect
                          label={t("push")}
                          options={pushOptions}
                          value={currentPolicy.push}
                          onChange={setPolicyPush}
                        />
                      </div>
                      <div className="flex flex-col gap-1">
                        <span className={fieldLabelClass}>{t("trigger")}</span>
                        <LaunchSelect
                          label={t("trigger")}
                          options={triggerOptions}
                          value={currentPolicy.trigger}
                          onChange={setPolicyTrigger}
                        />
                      </div>
                    </>
                  ) : null}
                </div>
              </div>
            </details>

            {publicationSelection !== null && (
              <CheckboxField
                isSelected={allowFlowPublication}
                onChange={(nextValue) =>
                  setAuthorizedPublication(
                    nextValue ? publicationSelection : null,
                  )
                }
              >
                {t("authorizeFlowPublication")}
              </CheckboxField>
            )}
            {(options.autonomousCompletionAvailable || execCompletion) && (
              <CheckboxField
                disabled={
                  !execCompletion &&
                  (!options.autonomousCompletionAvailable ||
                    execChecks !== "strict")
                }
                isSelected={execCompletion}
                onChange={(nextValue) => {
                  setExecCompletion(nextValue);
                  setExecutionEdits(
                    (current) => new Set([...current, "autonomousCompletion"]),
                  );
                }}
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
                  <span className={fieldLabelClass}>{t("execPreset")}</span>
                  <LaunchSelect
                    label={t("execPreset")}
                    options={execPresetOptions}
                    value={execPreset}
                    onChange={onExecPresetChange}
                  />
                </div>
                <Button
                  aria-expanded={execAdvancedOpen}
                  className="self-end h-auto justify-start whitespace-normal text-left"
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => setExecAdvancedOpen((v) => !v)}
                >
                  {execAdvancedOpen
                    ? t("execAdvancedHide")
                    : t("execAdvancedShow")}
                </Button>
              </div>
              {execAdvancedOpen ? (
                <div className="mt-3 grid gap-3 md:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <span className={fieldLabelClass}>{t("execChecks")}</span>
                    <LaunchSelect
                      label={t("execChecks")}
                      options={execChecksOptions}
                      value={execChecks}
                      onChange={(value) => {
                        setExecChecks(value);
                        setExecutionEdits(
                          (current) => new Set([...current, "checks"]),
                        );
                      }}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className={fieldLabelClass}>
                      {t("execHumanGate")}
                    </span>
                    <LaunchSelect
                      label={t("execHumanGate")}
                      options={execHumanGateOptions}
                      value={execHumanGate}
                      onChange={(value) => {
                        setExecHumanGate(value);
                        setExecutionEdits(
                          (current) => new Set([...current, "humanGate"]),
                        );
                      }}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className={fieldLabelClass}>
                      {t("execPromotion")}
                    </span>
                    <LaunchSelect
                      label={t("execPromotion")}
                      options={execPromotionOptions}
                      value={execPromotion}
                      onChange={(value) => {
                        setExecPromotion(value);
                        setExecutionEdits(
                          (current) => new Set([...current, "promotion"]),
                        );
                      }}
                    />
                  </div>
                </div>
              ) : null}
              {execAdvancedOpen && execGuardActive ? (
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
                  aria-expanded={execBudgetOpen}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => setExecBudgetOpen((v) => !v)}
                >
                  {execBudgetOpen ? t("budgetHide") : t("budgetShow")}
                </Button>
              </div>
              <p className="font-mono text-[10px] text-mute">
                {t("budgetHint")}
              </p>
              {execBudgetOpen ? (
                <div className="mt-3 flex flex-col gap-3">
                  {(["run", "task", "tree"] as const).map((scope) => (
                    <BudgetScopeFields
                      key={scope}
                      fieldLabels={budgetFieldLabels}
                      fieldPlaceholders={budgetFieldPlaceholders}
                      heading={t(`budgetScope.${scope}`)}
                      invalidLabel={t("budgetInvalid")}
                      scope={scope}
                      values={execBudget[scope] ?? {}}
                      onChange={(field, value) =>
                        onBudgetChange(scope, field, value)
                      }
                    />
                  ))}
                </div>
              ) : null}
              {unattendedUnbounded ? (
                <p
                  className="mt-2 flex items-start gap-1.5 rounded-[8px] border border-amber-line bg-amber-soft px-2.5 py-2 font-mono text-[10.5px] leading-[1.5] text-amber"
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

            {showOverride ? (
              <p className="font-mono text-[10.5px] text-amber">
                {t("overrideHint")}
              </p>
            ) : null}

            {error ? (
              <p
                aria-live="polite"
                className="rounded-[8px] border border-danger bg-danger-soft px-3 py-2 font-mono text-[12px] text-danger"
                role="alert"
              >
                {error}
              </p>
            ) : null}

            {scheduleMode ? (
              <div className="flex flex-col gap-2.5 rounded-[10px] border border-line bg-ivory/60 p-3">
                {hostOptions.length > 1 ? (
                  <p className="font-mono text-[11px] text-ink-2">
                    {t("scheduleDefaultHost")}
                  </p>
                ) : null}
                <OneTimeScheduleFields
                  compact
                  disabled={busy}
                  disambiguation={scheduleDisambiguation}
                  scheduledLocalTime={scheduledLocalTime}
                  timezone={scheduleTimezone}
                  onDisambiguationChange={setScheduleDisambiguation}
                  onLocalTimeChange={setScheduledLocalTime}
                  onTimezoneChange={setScheduleTimezone}
                />
              </div>
            ) : null}

            <div className="flex justify-end gap-2 border-t border-line-soft pt-3">
              {scheduleMode ? (
                <>
                  <Button
                    isDisabled={busy || pending}
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setOptionsError(false);
                      setScheduleMode(false);
                      scheduleUiDebug("launch-popover", "scheduleModeToggle", {
                        taskId,
                        timezone: scheduleTimezone,
                        isAmbiguous: schedulePreview?.isAmbiguous ?? false,
                        open: false,
                      });
                    }}
                  >
                    {t("returnToLaunch")}
                  </Button>
                  <Button
                    data-testid="launch-confirm-schedule"
                    isDisabled={
                      busy ||
                      pending ||
                      flowRunnerDraft !== null ||
                      options.flowPublicationRequired ||
                      scheduleDisabled
                    }
                    size="sm"
                    type="button"
                    variant="primary"
                    onClick={() => void scheduleLaunch()}
                  >
                    {busy ? t("scheduling") : t("confirmSchedule")}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    isDisabled={
                      busy ||
                      pending ||
                      flowRunnerDraft !== null ||
                      options.flowPublicationRequired ||
                      createDisabled
                    }
                    size="sm"
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setScheduleMode(true);
                      scheduleUiDebug("launch-popover", "scheduleModeToggle", {
                        taskId,
                        timezone: scheduleTimezone,
                        isAmbiguous: schedulePreview?.isAmbiguous ?? false,
                        open: true,
                      });
                    }}
                  >
                    {t("scheduleRun")}
                  </Button>
                  <Button
                    isDisabled={createDisabled}
                    size="sm"
                    type="button"
                    variant="primary"
                    onClick={() => void launch()}
                  >
                    {busy || pending ? t("creating") : t("createRun")}
                  </Button>
                </>
              )}
            </div>
          </fieldset>
        ) : null}
      </ModalSurface>
    </>
  );
}
