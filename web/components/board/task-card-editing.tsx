"use client";

import type {
  CheckStrictness,
  HumanGateAutonomy,
  PromotionTrigger,
} from "@/lib/runs/execution-policy";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { ReactElement } from "react";
import type {
  ExecutionPresetChoice,
  LaunchOptions,
  PromotionMode,
  TaskCardEditModalProps,
  TaskEditableTarget,
} from "./task-card-editing-helpers";

import { PencilSquareIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useEffect, useId, useState, useTransition } from "react";

import {
  markdownEditorLabels,
  TaskMarkdownEditor,
} from "@/components/social/task-markdown-editor";
import { Button } from "@/components/ui/button";
import { ModalSurface } from "@/components/ui/modal";
import { TextField } from "@/components/ui/text-field";
import { readApiError } from "@/lib/api-error";
import { expandExecutionPolicy } from "@/lib/runs/execution-policy";

import { TaskCardEditExecutionSection } from "./task-card-edit-execution-section";
import {
  applyExecutionPolicyAxes,
  buildTaskEditRequestBody,
  deriveTaskEditContext,
  resetExecutionPolicy,
  taskApiPath,
} from "./task-card-editing-helpers";

export type {
  TaskCardEditModalProps,
  TaskEditableTarget,
  TaskInlineEditableFieldProps,
} from "./task-card-editing-helpers";
export { TaskInlineEditableField } from "./task-inline-editable-field";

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
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  // RSC refreshes update relations while the edit keeps its original concurrency tokens.
  const [seed, setSeed] = useState(liveCard);
  const card = open && seed.taskId === liveCard.taskId ? seed : liveCard;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [confirmReloadDiscard, setConfirmReloadDiscard] = useState(false);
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
    setStaleConflict(false);
    setConfirmReloadDiscard(false);
    resetExecutionPolicy(source.executionPolicy, {
      setExecPreset,
      setExecChecks,
      setExecHumanGate,
      setExecPromotion,
    });
  }

  const hasServerRevisionDrift =
    card.revision !== liveCard.revision ||
    card.targetRevision !== liveCard.targetRevision;
  const isStale = hasServerRevisionDrift || staleConflict;
  const hasUnsavedChanges =
    title !== card.title ||
    prompt !== card.prompt ||
    flowId !== (card.flowId ?? "") ||
    assignedAgentLinkId !== (card.assignedAgentLinkId ?? "") ||
    runnerId !== (card.runnerId ?? "") ||
    baseBranch !== (card.baseBranch ?? "") ||
    targetBranch !== (card.targetBranch ?? "") ||
    promotionMode !== (card.promotionMode ?? "") ||
    priority !== card.priority ||
    execPreset !== (card.executionPolicy?.preset ?? "");

  function openEditor(): void {
    hydrateFromCard(liveCard);
    setOpen(true);
  }

  function reloadLatest(forceDiscard = false): void {
    if (!hasServerRevisionDrift) {
      setConfirmReloadDiscard(false);
      reloadOptions();
      startTransition(() => router.refresh());

      return;
    }
    if (hasUnsavedChanges && !forceDiscard) {
      setConfirmReloadDiscard(true);

      return;
    }
    hydrateFromCard(liveCard);
  }

  if (open && seed.taskId !== liveCard.taskId) setOpen(false);

  useEffect(() => {
    if (!open || options) return;

    const controller = new AbortController();
    const editorTarget = assignedAgentLinkId
      ? `agent:${assignedAgentLinkId}`
      : flowId
        ? `flow:${flowId}`
        : "unassigned";
    const params = new URLSearchParams({ taskId: card.taskId, editorTarget });

    fetch(`/api/runs/launch-options?${params}`, {
      signal: controller.signal,
    })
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
  }, [
    assignedAgentLinkId,
    card.taskId,
    flowId,
    open,
    options,
    optionsGeneration,
  ]);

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

  const { agentSelected, previewAgent, editBase, editTarget, targetChanged } =
    deriveTaskEditContext({ card, assignedAgentLinkId, flowId, options });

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
      const requestBody = buildTaskEditRequestBody({
        card,
        targetChanged,
        agentSelected,
        assignedAgentLinkId,
        flowId,
        title: nextTitle,
        prompt: nextPrompt,
        priority,
        editBase,
        baseBranch,
        editTarget,
        targetBranch,
        runnerId,
        promotionMode,
        execPreset,
        execChecks,
        execHumanGate,
        execPromotion,
      });
      const res = await fetch(taskApiPath(slug, card.number), {
        // Partial saves preserve dormant Flow defaults when an agent owns execution.
        method: card.targetOnly || agentSelected ? "PATCH" : "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(requestBody),
      });

      if (!res.ok) {
        if (res.status === 409) {
          setStaleConflict(true);
          startTransition(() => router.refresh());
        }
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

  const disabled = busy || pending;
  const fieldsDisabled = disabled || card.targetOnly === true;

  const modal = (
    <ModalSurface
      autoFocusClose
      disableTransform
      bodyClassName="grid min-h-0 grid-cols-1 gap-0 overflow-y-auto p-0 lg:grid-cols-[minmax(0,1fr)_320px] lg:grid-rows-[minmax(0,1fr)] lg:overflow-hidden"
      busy={disabled}
      closeLabel={tBoard("editClose")}
      footer={
        <>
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
            disabled={
              disabled ||
              (targetChanged && (loadingOptions || optionsError)) ||
              (card.targetOnly && !targetChanged)
            }
            size="sm"
            type="button"
            variant="primary"
            onClick={() => void save()}
          >
            {busy || pending ? tBoard("editSaving") : tCommon("save")}
          </Button>
        </>
      }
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
          {isStale ? (
            <div
              className="flex flex-col gap-2 rounded-md border border-attention/40 bg-attention-soft px-2.5 py-2 text-xs text-attention"
              role="status"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>{tBoard("editStale")}</span>
                <Button
                  data-testid="task-edit-reload-latest"
                  disabled={disabled}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => reloadLatest()}
                >
                  {tBoard("editReloadLatest")}
                </Button>
              </div>
              {confirmReloadDiscard ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 border-t border-attention/30 pt-2"
                  data-testid="task-edit-reload-confirm-banner"
                >
                  <span>{tBoard("editReloadDiscardWarning")}</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      data-testid="task-edit-reload-keep-draft"
                      disabled={disabled}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => setConfirmReloadDiscard(false)}
                    >
                      {tBoard("editReloadKeepDraft")}
                    </Button>
                    <Button
                      data-testid="task-edit-reload-confirm"
                      disabled={disabled}
                      size="sm"
                      type="button"
                      variant="danger-soft"
                      onClick={() => reloadLatest(true)}
                    >
                      {tBoard("editReloadDiscardConfirm")}
                    </Button>
                  </div>
                </div>
              ) : null}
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

      <TaskCardEditExecutionSection
        agentSelected={agentSelected}
        assignedAgentLinkId={assignedAgentLinkId}
        baseBranch={baseBranch}
        disabled={disabled}
        editBase={editBase}
        editTarget={editTarget}
        execChecks={execChecks}
        execHumanGate={execHumanGate}
        execPreset={execPreset}
        execPromotion={execPromotion}
        fieldsDisabled={fieldsDisabled}
        flowId={flowId}
        loadingOptions={loadingOptions}
        options={options}
        optionsError={optionsError}
        previewAgent={previewAgent}
        priority={priority}
        promotionMode={promotionMode}
        relationCandidates={relationCandidates}
        relations={liveCard.relations}
        runnerId={runnerId}
        slug={slug}
        targetBranch={targetBranch}
        taskNumber={card.number}
        onBaseBranchChange={setBaseBranch}
        onExecChecksChange={setExecChecks}
        onExecHumanGateChange={setExecHumanGate}
        onExecPresetChange={onExecPresetChange}
        onExecPromotionChange={setExecPromotion}
        onExecutionTargetChange={(flow, agent) => {
          setFlowId(flow);
          setAssignedAgentLinkId(agent);
          reloadOptions();
        }}
        onPriorityChange={setPriority}
        onPromotionModeChange={setPromotionMode}
        onReloadOptions={reloadOptions}
        onRunnerIdChange={setRunnerId}
        onTargetBranchChange={setTargetBranch}
      />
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
