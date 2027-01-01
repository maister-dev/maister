"use client";

import type {
  CheckStrictness,
  ExecutionPolicy,
  ExecutionPolicyOverrides,
  ExecutionPreset,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type { LaunchOptions as LaunchOptionsPayload } from "@/components/board/launch/launch-pure";
import type {
  RelationCandidate,
  RelationsEditorLabels,
} from "@/components/social/relations-editor";
import type {
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  ReactElement,
  ReactNode,
  RefObject,
} from "react";
import type { TaskRelationView } from "@/lib/social/relations";
import type { TaskPriority } from "@/lib/tasks/criticality";

import {
  CheckIcon,
  PencilSquareIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition } from "react";

import { deliveryStrategyMessageKey } from "@/components/runs/delivery-strategy-label";
import { ModalSurface } from "@/components/ui/modal";
import { TaskExecutionTargetField } from "@/components/board/task-execution-target-field";
import { SelectField as SharedSelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { MarkdownBody } from "@/components/social/markdown-body";
import { RelationsEditor } from "@/components/social/relations-editor";
import {
  markdownEditorLabels,
  TaskMarkdownEditor,
} from "@/components/social/task-markdown-editor";
import { readApiError } from "@/lib/api-error";
import {
  blindShipLockedOptions,
  expandExecutionPolicy,
} from "@/lib/runs/execution-policy";

type EditableTaskField = "title" | "prompt";
type PromotionMode = "" | "local_merge" | "pull_request";
type ExecutionPresetChoice = "" | ExecutionPreset;

type LaunchFlowOption = {
  id: string;
  name: string;
  enabled: boolean;
  disabledReason?: string | null;
};

type LaunchRunnerOption = {
  id: string;
  adapter: string;
  capabilityAgent: string;
  model: string;
  readinessStatus: string;
  enabled: boolean;
};

type LaunchOptions = Pick<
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

type TranslationFn = (key: string) => string;

const EXECUTION_PRESET_LABEL: Record<ExecutionPreset, string> = {
  supervised: "execPresetSupervised",
  assisted: "execPresetAssisted",
  unattended: "execPresetUnattended",
};

const FLOW_DISABLED_REASON_LABEL: Record<string, string> = {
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

function taskApiPath(slug: string, taskNumber: number): string {
  return `/api/projects/${encodeURIComponent(slug)}/tasks/${taskNumber}`;
}

function SelectField<T extends string>(props: {
  label: string;
  value: T;
  disabled?: boolean;
  options: Array<{ value: T; label: string; disabled?: boolean }>;
  onChange: (value: T) => void;
}): ReactElement {
  return (
    <SharedSelectField
      disabled={props.disabled}
      label={props.label}
      options={props.options}
      value={props.value}
      onChange={(value) => {
        const option = props.options.find(
          (candidate) => candidate.value === value,
        );

        if (option && !option.disabled) props.onChange(option.value);
      }}
    />
  );
}

function relationLabels(tTaskDetail: TranslationFn): RelationsEditorLabels {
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

function runnerLabel(runner: LaunchRunnerOption): string {
  return `${runner.id} · ${runner.model}`;
}

function flowDisabledReasonLabel(
  flow: LaunchFlowOption,
  tBoard: TranslationFn,
): string {
  if (!flow.disabledReason) return tBoard("editFlowUnavailable");

  return tBoard(
    FLOW_DISABLED_REASON_LABEL[flow.disabledReason] ?? "editFlowUnavailable",
  );
}

function flowOptionLabel(
  flow: LaunchFlowOption,
  tBoard: TranslationFn,
): string {
  if (flow.enabled) return flow.name;

  return `${flow.name} · ${flowDisabledReasonLabel(flow, tBoard)}`;
}

function expandFlowOptions(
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

function expandRunnerOptions(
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

type ExecutionPolicySetters = {
  setExecPreset: (value: ExecutionPresetChoice) => void;
  setExecChecks: (value: CheckStrictness) => void;
  setExecHumanGate: (value: HumanGateAutonomy) => void;
  setExecPromotion: (value: PromotionTrigger) => void;
};

function applyExecutionPolicyAxes(
  policy: ExecutionPolicy,
  setters: Omit<ExecutionPolicySetters, "setExecPreset">,
): void {
  const expanded = expandExecutionPolicy(policy);

  setters.setExecChecks(expanded.checks);
  setters.setExecHumanGate(expanded.humanGate);
  setters.setExecPromotion(expanded.promotion);
}

function resetExecutionPolicy(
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

function buildExecutionPolicy(args: {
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

export function TaskInlineEditableField({
  slug,
  taskNumber,
  field,
  value,
  canEdit,
  className,
  href,
  multiline = false,
  renderView,
}: TaskInlineEditableFieldProps): ReactElement {
  const tBoard = useTranslations("board");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!editing) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [editing]);

  function cancel(): void {
    setDraft(value);
    setError(null);
    setEditing(false);
  }

  async function save(): Promise<void> {
    const trimmed = draft.trim();

    if (trimmed.length === 0) {
      setError(tBoard("editValidationRequired"));

      return;
    }

    setError(null);
    setBusy(true);

    const body = field === "title" ? { title: trimmed } : { prompt: trimmed };

    try {
      const res = await fetch(taskApiPath(slug, taskNumber), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setEditing(false);
      startTransition(() => router.refresh());
    } catch {
      setError(tBoard("editErrorGeneric"));
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void save();
  }

  function onKeyDown(
    event: ReactKeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void {
    if (event.key === "Escape") {
      event.preventDefault();
      cancel();

      return;
    }

    if (
      multiline &&
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey)
    ) {
      event.preventDefault();
      void save();
    }
  }

  if (editing) {
    return (
      <form
        className={clsx("flex w-full min-w-0 flex-col gap-1", className)}
        onSubmit={onSubmit}
      >
        {multiline ? (
          <TaskMarkdownEditor
            autoFocusOnMount
            disabled={busy || pending}
            labels={markdownEditorLabels(tBoard)}
            textareaClassName="min-h-[96px] text-[11px] leading-[1.45]"
            value={draft}
            onCancelShortcut={cancel}
            onChange={setDraft}
            onSubmitShortcut={save}
          />
        ) : (
          <TextField
            aria-label={tBoard("editTitleLabel")}
            disabled={busy || pending}
            font="sans"
            inputRef={inputRef as RefObject<HTMLInputElement>}
            size="sm"
            value={draft}
            onChange={setDraft}
            onKeyDown={onKeyDown}
          />
        )}
        <div className="flex items-center gap-1.5">
          <Button
            isIconOnly
            aria-label={tBoard("editSave")}
            disabled={busy || pending}
            size="sm"
            type="submit"
            variant="secondary"
          >
            <CheckIcon className="h-3.5 w-3.5" />
          </Button>
          <Button
            isIconOnly
            aria-label={tBoard("editCancel")}
            disabled={busy || pending}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={cancel}
          >
            <XMarkIcon className="h-3.5 w-3.5" />
          </Button>
          {error ? (
            <span className="text-[11px] font-medium text-danger" role="alert">
              {error}
            </span>
          ) : null}
        </div>
      </form>
    );
  }

  const editLabel =
    field === "title" ? tBoard("editTitle") : tBoard("editDescription");
  const content = renderView ? (
    renderView(value)
  ) : multiline && field === "prompt" ? (
    <MarkdownBody text={value} variant="compact" />
  ) : href ? (
    <Link
      className="min-w-0 break-words align-middle hover:text-amber hover:underline"
      href={href}
    >
      {value}
    </Link>
  ) : (
    <span className="min-w-0 whitespace-pre-wrap break-words">{value}</span>
  );

  return (
    <div
      className={clsx("group/edit flex min-w-0 items-start gap-1.5", className)}
    >
      <div className="min-w-0 flex-1">{content}</div>
      {canEdit ? (
        <Button
          isIconOnly
          aria-label={editLabel}
          className="mt-px flex-none opacity-0 group-hover/edit:opacity-100 focus:opacity-100"
          size="sm"
          type="button"
          variant="secondary"
          onClick={() => {
            setDraft(value);
            setEditing(true);
          }}
        >
          <PencilSquareIcon className="h-3.5 w-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

export function TaskCardEditModal({
  card: liveCard,
  slug,
  canEdit,
  relationCandidates,
  triggerClassName,
}: TaskCardEditModalProps): ReactElement | null {
  const tBoard = useTranslations("board");
  const tApiErrors = useTranslations("apiErrors");
  const tCommon = useTranslations("common");
  const tLaunch = useTranslations("launch");
  const tRun = useTranslations("run");
  const tTaskDetail = useTranslations("taskDetail");
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  // RSC refreshes update relations while the edit keeps its original concurrency tokens.
  const [seed, setSeed] = useState(liveCard);
  const card = open && seed.taskId === liveCard.taskId ? seed : liveCard;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [optionsError, setOptionsError] = useState(false);
  const [optionsGeneration, setOptionsGeneration] = useState(0);
  const loadingOptions = open && options === null && !optionsError;
  const [title, setTitle] = useState(card.title);
  const [prompt, setPrompt] = useState(card.prompt);
  const [flowId, setFlowId] = useState(card.flowId ?? "");
  const [assignedAgentLinkId, setAssignedAgentLinkId] = useState(
    card.assignedAgentLinkId ?? "",
  );
  const [runnerId, setRunnerId] = useState(card.runnerId ?? "");
  const [baseBranch, setBaseBranch] = useState(card.baseBranch ?? "");
  const [targetBranch, setTargetBranch] = useState(card.targetBranch ?? "");
  const [promotionMode, setPromotionMode] = useState<PromotionMode>(
    card.promotionMode ?? "",
  );
  const [priority, setPriority] = useState<TaskPriority>(card.priority);
  const [execPreset, setExecPreset] = useState<ExecutionPresetChoice>(
    card.executionPolicy?.preset ?? "",
  );
  const [execChecks, setExecChecks] = useState<CheckStrictness>("strict");
  const [execHumanGate, setExecHumanGate] = useState<HumanGateAutonomy>("stop");
  const [execPromotion, setExecPromotion] =
    useState<PromotionTrigger>("manual");
  const dialogId = useId();
  const branchListId = useId();
  const descriptionLabelId = useId();

  function close(): void {
    setOpen(false);
  }

  function reloadOptions(): void {
    setOptions(null);
    setOptionsError(false);
    setOptionsGeneration((generation) => generation + 1);
  }

  function hydrateFromCard(source: TaskEditableTarget): void {
    setSeed(source);
    setTitle(source.title);
    setPrompt(source.prompt);
    setFlowId(source.flowId ?? "");
    setAssignedAgentLinkId(source.assignedAgentLinkId ?? "");
    setRunnerId(source.runnerId ?? "");
    setBaseBranch(source.baseBranch ?? "");
    setTargetBranch(source.targetBranch ?? "");
    setPromotionMode(source.promotionMode ?? "");
    setPriority(source.priority);
    reloadOptions();
    setError(null);
    resetExecutionPolicy(source.executionPolicy, {
      setExecPreset,
      setExecChecks,
      setExecHumanGate,
      setExecPromotion,
    });
  }

  function openEditor(): void {
    hydrateFromCard(liveCard);
    setOpen(true);
  }

  function reloadLatest(): void {
    hydrateFromCard(liveCard);
  }

  if (open && seed.taskId !== liveCard.taskId) setOpen(false);

  useEffect(() => {
    if (!open || options) return;

    const controller = new AbortController();
    const editorTarget = assignedAgentLinkId
      ? `agent:${assignedAgentLinkId}`
      : flowId ? `flow:${flowId}` : "unassigned";
    const params = new URLSearchParams({ taskId: card.taskId, editorTarget });

    fetch(
      `/api/runs/launch-options?${params}`,
      {
        signal: controller.signal,
      },
    )
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));

        return (await res.json()) as LaunchOptions;
      })
      .then((payload) => {
        if (!controller.signal.aborted) setOptions(payload);
      })
      .catch(() => {
        if (!controller.signal.aborted) setOptionsError(true);
      });

    return () => controller.abort();
  }, [assignedAgentLinkId, card.taskId, flowId, open, options, optionsGeneration]);

  useEffect(() => {
    if (
      !open ||
      card.executionPolicy !== null ||
      execPreset !== "" ||
      !options
    ) {
      return;
    }

    applyExecutionPolicyAxes(options.executionPolicyDefault, {
      setExecChecks,
      setExecHumanGate,
      setExecPromotion,
    });
  }, [card.executionPolicy, execPreset, open, options]);

  function onExecPresetChange(value: ExecutionPresetChoice): void {
    setExecPreset(value);

    if (value === "") {
      applyExecutionPolicyAxes(
        options?.executionPolicyDefault ?? {
          preset: "supervised",
        },
        {
          setExecChecks,
          setExecHumanGate,
          setExecPromotion,
        },
      );

      return;
    }

    const expanded = expandExecutionPolicy({ preset: value });

    setExecChecks(expanded.checks);
    setExecHumanGate(expanded.humanGate);
    setExecPromotion(expanded.promotion);
  }

  const agentSelected = assignedAgentLinkId !== "";
  const previewAgent =
    agentSelected && options?.assignedAgent?.linkId === assignedAgentLinkId &&
    options.assignedAgent.targetBranchOrigin ? options.assignedAgent : null;
  const editBase = !agentSelected ||
    ((previewAgent?.workspace === "worktree" || previewAgent?.workspace === "repo_read") &&
      !previewAgent.baseOverrideOrigin && !previewAgent.baseBranchFixed);
  const editTarget = !agentSelected ||
    (previewAgent?.workspace === "worktree" && options?.deliveryPolicyDefault.strategy !== "publish_branch");
  const targetChanged =
    (card.assignedAgentLinkId ?? "") !== assignedAgentLinkId ||
    (card.flowId ?? "") !== flowId;

  async function save(): Promise<void> {
    if (card.targetOnly && !targetChanged) return;
    const nextTitle = title.trim();
    const nextPrompt = prompt.trim();

    if (
      !card.targetOnly &&
      (nextTitle.length === 0 || nextPrompt.length === 0)
    ) {
      setError(tBoard("editValidationRequired"));

      return;
    }

    setBusy(true);
    setError(null);

    try {
      const executionTarget =
        assignedAgentLinkId !== ""
          ? { kind: "agent" as const, attachmentId: assignedAgentLinkId }
          : flowId !== ""
            ? { kind: "flow" as const, flowId }
            : { kind: "unassigned" as const };
      const targetPatch = {
        expectedRevision: card.revision,
        ...(targetChanged
          ? { executionTarget, expectedTargetRevision: card.targetRevision }
          : {}),
      };
      const res = await fetch(taskApiPath(slug, card.number), {
        // Partial saves preserve dormant Flow defaults when an agent owns execution.
        method: card.targetOnly || agentSelected ? "PATCH" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          card.targetOnly
            ? targetPatch
            : {
                ...targetPatch,
                title: nextTitle,
                prompt: nextPrompt,
                priority,
                ...(editBase ? { baseBranch: baseBranch.trim() || null } : {}),
                ...(editTarget ? { targetBranch: targetBranch.trim() || null } : {}),
                ...(agentSelected
                  ? { runnerId: null }
                  : {
                      runnerId: runnerId || null,
                      promotionMode: promotionMode || null,
                      executionPolicy: buildExecutionPolicy({
                        initialPolicy: card.executionPolicy,
                        preset: execPreset,
                        checks: execChecks,
                        humanGate: execHumanGate,
                        promotion: execPromotion,
                      }),
                    }),
              },
        ),
      });

      if (!res.ok) {
        setError(await readApiError(res, tApiErrors));

        return;
      }

      setOpen(false);
      startTransition(() => router.refresh());
    } catch {
      setError(tBoard("editErrorGeneric"));
    } finally {
      setBusy(false);
    }
  }

  const flowOptions = expandFlowOptions(flowId, options);
  const hasLaunchableFlowOptions = flowOptions.some((flow) => flow.enabled);
  const runnerOptions = expandRunnerOptions(runnerId, options);
  const disabled = busy || pending;
  const fieldsDisabled = disabled || card.targetOnly === true;
  const execDisabled = fieldsDisabled || execPreset === "";
  const defaultRunner =
    options?.selectedRunnerId && options.selectedRunnerId.length > 0
      ? (runnerOptions.find(
          (runner) => runner.id === options.selectedRunnerId,
        ) ?? null)
      : null;
  const defaultRunnerLabel = defaultRunner
    ? runnerLabel(defaultRunner)
    : (options?.selectedRunnerId ?? null);
  const runnerDefaultOptionLabel = defaultRunnerLabel
    ? tBoard("editDefaultValue", { value: defaultRunnerLabel })
    : tLaunch("runnerDefault");
  const baseBranchDefaultValue = options?.defaultBaseBranch ?? null;
  const baseBranchDefaultLabel = baseBranchDefaultValue
    ? tBoard("editDefaultValue", { value: baseBranchDefaultValue })
    : tBoard("editBaseBranchPlaceholder");
  const effectiveBaseBranch = (editBase && baseBranch.trim()) || baseBranchDefaultValue;
  const effectiveTargetBranch =
    previewAgent && previewAgent.targetBranchOrigin !== "base_derived"
      ? options?.defaultTargetBranch
      : effectiveBaseBranch;
  const targetBranchDefaultLabel = effectiveTargetBranch
    ? tBoard("editDefaultValue", { value: effectiveTargetBranch })
    : tBoard("editTargetBranchPlaceholder");
  const deliveryStrategyDefaultLabel = options?.deliveryPolicyDefault
    ? tBoard("editDefaultValue", {
        value: tLaunch(
          deliveryStrategyMessageKey(options.deliveryPolicyDefault.strategy),
        ),
      })
    : tBoard("editPromotionDefault");
  const executionPresetDefaultLabel = options?.executionPolicyDefault
    ? tBoard("editDefaultValue", {
        value: tLaunch(
          EXECUTION_PRESET_LABEL[options.executionPolicyDefault.preset],
        ),
      })
    : tBoard("editExecutionPolicyDefault");
  const execLocks = blindShipLockedOptions({
    checks: execChecks,
    humanGate: execHumanGate,
    promotion: execPromotion,
  });
  const modal = (
    <ModalSurface
      autoFocusClose
      disableTransform
      bodyClassName="grid min-h-0 grid-cols-1 gap-0 overflow-y-auto p-0 lg:grid-cols-[minmax(0,1fr)_320px] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden"
      busy={disabled}
      closeLabel={tBoard("editClose")}
      isOpen={open}
      size="xl"
      subtitle={card.keyRef}
      title={tBoard("editTask")}
      titleId={dialogId}
      onClose={close}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="flex h-full min-h-0 flex-col gap-4 px-5 py-4 lg:overflow-y-auto">
          {card.targetOnly ? (
            <p className="text-xs text-mute" role="status">
              {tBoard("editTargetOnly")}
            </p>
          ) : null}
          {card.revision !== liveCard.revision ||
          card.targetRevision !== liveCard.targetRevision ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-attention/40 bg-attention-soft px-2.5 py-2 text-xs text-attention"
              role="status"
            >
              <span>{tBoard("editStale")}</span>
              <Button
                data-testid="task-edit-reload-latest"
                disabled={disabled}
                size="sm"
                type="button"
                variant="secondary"
                onClick={reloadLatest}
              >
                {tBoard("editReloadLatest")}
              </Button>
            </div>
          ) : null}
          <TextField
            disabled={fieldsDisabled}
            label={tBoard("editTitleLabel")}
            size="sm"
            value={title}
            onChange={(nextValue) => setTitle(nextValue)}
          />

          <div
            aria-labelledby={descriptionLabelId}
            className="flex min-h-[290px] flex-col gap-1.5"
            role="group"
          >
            <span
              className="font-mono text-[9.5px] font-bold uppercase tracking-[0.06em] text-mute"
              id={descriptionLabelId}
            >
              {tBoard("editDescriptionLabel")}
            </span>
            <TaskMarkdownEditor
              className="min-h-[250px] flex-1 bg-ivory"
              disabled={fieldsDisabled}
              labels={markdownEditorLabels(tBoard)}
              textareaClassName="min-h-[200px] flex-1 bg-ivory"
              value={prompt}
              onChange={setPrompt}
            />
          </div>

          {error ? (
            <p className="m-0 text-[12px] font-medium text-danger" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>

      <aside className="min-h-0 overflow-hidden border-t border-line bg-ivory lg:border-l lg:border-t-0">
        <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto px-4 py-4 max-lg:overflow-y-visible">
          <div className="flex items-center justify-between gap-2">
            <h3 className="m-0 text-sm font-semibold text-ink">
              {tBoard("editProperties")}
            </h3>
            {loadingOptions ? (
              <span className="font-mono text-[10px] text-mute">
                {tBoard("editOptionsLoading")}
              </span>
            ) : null}
          </div>
          {options?.branchesUnavailable && options.assignedAgent?.workspace !== "none" ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[color-mix(in_oklab,var(--attention)_45%,var(--line))] bg-[color-mix(in_oklab,var(--attention)_14%,var(--paper))] px-2 py-1.5 text-[11px] font-medium text-attention"
              role="status"
            >
              <span>{tLaunch("branchesUnavailable")}</span>
              <Button
                disabled={loadingOptions}
                size="sm"
                type="button"
                variant="secondary"
                onClick={reloadOptions}
              >
                {tLaunch("retryBranches")}
              </Button>
            </div>
          ) : null}
          {optionsError ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-[color-mix(in_oklab,var(--attention)_45%,var(--line))] bg-[color-mix(in_oklab,var(--attention)_14%,var(--paper))] px-2 py-1.5 text-[11px] font-medium text-attention"
              role="alert"
            >
              <span>{tBoard("editOptionsUnavailable")}</span>
              <Button
                disabled={loadingOptions}
                size="sm"
                type="button"
                variant="secondary"
                onClick={reloadOptions}
              >
                {tLaunch("retryOptions")}
              </Button>
            </div>
          ) : null}
          <div className="grid gap-3">
            <TaskExecutionTargetField
              agentLinkId={assignedAgentLinkId}
              agents={(options?.taskAgents ?? []).map((agent) => ({
                value: agent.linkId,
                label: agent.eligible
                  ? agent.name + " (" + agent.packageName + ")"
                  : agent.name + " · " + tBoard("editAgentUnavailable"),
                disabled: !agent.eligible,
              }))}
              disabled={disabled || loadingOptions || optionsError}
              flowId={flowId}
              flowLabel={tLaunch("flow")}
              flowNone={tBoard("editNoFlow")}
              flows={flowOptions.map((flow) => ({
                value: flow.id,
                label: flowOptionLabel(flow, tBoard),
                disabled: !flow.enabled,
              }))}
              onChange={(flow, agent) => {
                setFlowId(flow);
                setAssignedAgentLinkId(agent);
                if (agent !== "") setRunnerId("");
                reloadOptions();
              }}
            />
            {agentSelected ? (
              <div className="grid gap-1 text-xs text-mute" data-testid="task-edit-agent-settings">
                {previewAgent && options ? (
                  <>
                    <strong className="text-ink">
                      {tLaunch(EXECUTION_PRESET_LABEL[options.executionPolicyDefault.preset])}
                      {defaultRunner ? ` · ${runnerLabel(defaultRunner)}` : ""}
                    </strong>
                    <span>
                      {previewAgent.workspace === "worktree"
                        ? [
                            tLaunch(deliveryStrategyMessageKey(options.deliveryPolicyDefault.strategy)),
                            tLaunch(options.deliveryPolicyDefault.trigger === "auto_on_ready" ? "triggerAutoOnReady" : "triggerManual"),
                          ].join(" · ")
                        : tLaunch("nonCodeReport")}
                    </span>
                    {previewAgent.baseOverrideOrigin ? (
                      <span>
                        {tRun("baseBranch")} · {options.defaultBaseBranch} · {tBoard(
                          previewAgent.baseOverrideOrigin === "workspace_ref"
                            ? "editAgentBaseWorkspace"
                            : previewAgent.baseOverrideOrigin === "link_override"
                              ? "editAgentBaseLink"
                              : "editAgentBaseRecommended",
                        )}
                      </span>
                    ) : null}
                  </>
                ) : null}
                <p>{tBoard("editAgentSettingsHint")}</p>
              </div>
            ) : null}
            {!agentSelected && flowOptions.length > 0 && !hasLaunchableFlowOptions ? (
              <p className="m-0 font-mono text-[10px] leading-snug text-mute">
                {tBoard("editNoLaunchableFlows")}
              </p>
            ) : null}
            {!agentSelected ? (
              <SelectField
                disabled={fieldsDisabled || loadingOptions || optionsError}
                label={tLaunch("runner")}
                options={[
                  { value: "", label: runnerDefaultOptionLabel },
                  ...runnerOptions.map((runner) => ({
                    value: runner.id,
                    label: runnerLabel(runner),
                    disabled:
                      !runner.enabled || runner.readinessStatus !== "Ready",
                  })),
                ]}
                value={runnerId}
                onChange={setRunnerId}
              />
            ) : null}
            {editBase ? (
              <TextField
                disabled={fieldsDisabled}
                label={tRun("baseBranch")}
                list={branchListId}
                placeholder={baseBranchDefaultLabel}
                size="sm"
                value={baseBranch}
                onChange={(nextValue) => setBaseBranch(nextValue)}
              />
            ) : null}
            {editTarget ? (
              <TextField
                disabled={fieldsDisabled}
                label={tRun("targetBranch")}
                list={branchListId}
                placeholder={targetBranchDefaultLabel}
                value={targetBranch}
                onChange={setTargetBranch}
              />
            ) : null}
            <datalist id={branchListId}>
              {(options?.branches ?? []).map((branch) => (
                <option key={branch} value={branch} />
              ))}
            </datalist>
            {!agentSelected ? (
              <SelectField<PromotionMode>
                disabled={fieldsDisabled}
                label={tBoard("editDeliveryStrategyLabel")}
                options={[
                  { value: "", label: deliveryStrategyDefaultLabel },
                  {
                    value: "local_merge",
                    label: tBoard("editPromotionLocalMerge"),
                  },
                  {
                    value: "pull_request",
                    label: tLaunch("promotionPullRequest"),
                  },
                ]}
                value={promotionMode}
                onChange={setPromotionMode}
              />
            ) : null}
            <SelectField<TaskPriority>
              disabled={fieldsDisabled}
              label={tBoard("editPriorityLabel")}
              options={[
                { value: "low", label: tBoard("priorityLow") },
                { value: "normal", label: tBoard("priorityNormal") },
                { value: "high", label: tBoard("priorityHigh") },
                { value: "urgent", label: tBoard("priorityUrgent") },
              ]}
              value={priority}
              onChange={setPriority}
            />
          </div>

          {!agentSelected ? (
            <div className="border-t border-line-soft pt-3">
              <div className="grid gap-3">
                <SelectField<ExecutionPresetChoice>
                  disabled={fieldsDisabled}
                  label={tLaunch("execPreset")}
                  options={[
                    {
                      value: "",
                      label: executionPresetDefaultLabel,
                    },
                    {
                      value: "supervised",
                      label: tLaunch("execPresetSupervised"),
                    },
                    {
                      value: "assisted",
                      label: tLaunch("execPresetAssisted"),
                    },
                    {
                      value: "unattended",
                      label: tLaunch("execPresetUnattended"),
                    },
                  ]}
                  value={execPreset}
                  onChange={onExecPresetChange}
                />
                <SelectField<CheckStrictness>
                  disabled={execDisabled}
                  label={tLaunch("execChecks")}
                  options={[
                    { value: "strict", label: tLaunch("execChecksStrict") },
                    {
                      value: "advisory",
                      label: tLaunch("execChecksAdvisory"),
                      disabled: execLocks.relaxedChecksDisabled,
                    },
                    {
                      value: "skip",
                      label: tLaunch("execChecksSkip"),
                      disabled: execLocks.relaxedChecksDisabled,
                    },
                  ]}
                  value={execChecks}
                  onChange={setExecChecks}
                />
                <SelectField<HumanGateAutonomy>
                  disabled={execDisabled}
                  label={tLaunch("execHumanGate")}
                  options={[
                    {
                      value: "stop",
                      label: tLaunch("execHumanGateStop"),
                    },
                    {
                      value: "auto_pass",
                      label: tLaunch("execHumanGateAutoPass"),
                      disabled: execLocks.autoPassDisabled,
                    },
                  ]}
                  value={execHumanGate}
                  onChange={setExecHumanGate}
                />
                <SelectField<PromotionTrigger>
                  disabled={execDisabled}
                  label={tBoard("editExecutionPromotionLabel")}
                  options={[
                    {
                      value: "manual",
                      label: tLaunch("execPromotionManual"),
                    },
                    {
                      value: "auto_on_ready",
                      label: tLaunch("execPromotionAuto"),
                      disabled: execLocks.autoPromoteDisabled,
                    },
                  ]}
                  value={execPromotion}
                  onChange={setExecPromotion}
                />
              </div>
            </div>
          ) : null}

          <div className="border-t border-line-soft pt-3">
            <RelationsEditor
              canEdit={!fieldsDisabled}
              labels={relationLabels(tTaskDetail)}
              relationCandidates={relationCandidates}
              relations={liveCard.relations}
              slug={slug}
              taskNumber={card.number}
            />
          </div>

          <div className="mt-auto flex items-center justify-end gap-2 border-t border-line-soft pt-3">
            <Button
              disabled={disabled}
              size="sm"
              type="button"
              variant="secondary"
              onClick={close}
            >
              {tCommon("cancel")}
            </Button>
            <Button
              disabled={disabled || (targetChanged && (loadingOptions || optionsError)) || (card.targetOnly && !targetChanged)}
              size="sm"
              type="button"
              variant="primary"
              onClick={() => void save()}
            >
              {busy || pending ? tBoard("editSaving") : tCommon("save")}
            </Button>
          </div>
        </div>
      </aside>
    </ModalSurface>
  );

  if (!canEdit) return null;

  const triggerClass =
    triggerClassName ??
    "flex-none opacity-0 group-hover/task:opacity-100 focus:opacity-100";

  return (
    <>
      <Button
        isIconOnly
        aria-label={tBoard("editTask")}
        className={triggerClass}
        data-testid="task-card-edit-trigger"
        size="sm"
        type="button"
        variant="secondary"
        onClick={openEditor}
      >
        <PencilSquareIcon className="h-4 w-4" />
      </Button>
      {modal}
    </>
  );
}
