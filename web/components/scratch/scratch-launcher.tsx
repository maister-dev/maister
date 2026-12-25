"use client";

import type {
  AttachmentInput,
  AttachmentKind,
  ScratchLauncherProps,
} from "@/components/scratch/launcher/scratch-launcher-types";
import type { ApiErrorBody } from "@/lib/api-error";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";
import type { ReactElement } from "react";

import { useSearchParams } from "next/navigation";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { useImagePaste } from "@/components/attachments/use-image-paste";
import { ScratchPromptComposerSection } from "@/components/scratch/launcher/scratch-prompt-composer-section";
import { ScratchRunnerCapabilitiesSection } from "@/components/scratch/launcher/scratch-runner-capabilities-section";
import {
  ScratchWorkspaceFooterBar,
  ScratchWorkspaceHeader,
} from "@/components/scratch/launcher/scratch-workspace-section";
import { useScratchLaunchOptions } from "@/components/scratch/launcher/use-scratch-launch-options";
import { useScratchLaunchSubmit } from "@/components/scratch/launcher/use-scratch-launch-submit";
import { apiErrorText } from "@/lib/api-error";
import { SCRATCH_FILE_LIMITS } from "@/lib/attachments/clipboard-images";
import { errorText } from "@/lib/scratch-runs/dialog";
import { useLatestRef } from "@/lib/use-latest-ref";

export type { ScratchLauncherProps } from "@/components/scratch/launcher/scratch-launcher-types";

export function ScratchLauncher({
  initialProjectId,
  linkedTaskId,
  projectConversation = false,
  initialPrompt = "",
  productSource,
  onBusyChange,
  onLaunched,
  embedded = false,
}: ScratchLauncherProps = {}): ReactElement {
  const t = useTranslations("scratch");
  const tApiErrors = useTranslations("apiErrors");
  const searchParams = useSearchParams();
  const requestedProjectId =
    initialProjectId ?? searchParams.get("projectId") ?? "";

  const [selectedVisibility, setSelectedVisibility] =
    useState<ScratchVisibility>("private");
  const visibility = linkedTaskId ? "project" : selectedVisibility;
  const [error, setError] = useState<string | null>(null);
  const [workspaceName, setWorkspaceName] = useState("");
  const [linkedIssueUrl, setLinkedIssueUrl] = useState("");
  const [prompt, setPrompt] = useState(initialPrompt);
  const [attachments, setAttachments] = useState<AttachmentInput[]>([]);

  const formRef = useRef<HTMLFormElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const tRef = useLatestRef(t);
  const tApiErrorsRef = useLatestRef(tApiErrors);

  const formatLauncherError = useCallback(
    (body: ApiErrorBody): string => {
      const scratchKey = errorText(body);

      return scratchKey !== "errorGeneric"
        ? tRef.current(scratchKey)
        : apiErrorText(body, tApiErrorsRef.current);
    },
    [tRef, tApiErrorsRef],
  );

  const machineLabels = useMemo(
    () => ({
      machineAuto: t("machineAuto"),
      machineInherited: (label: string) => t("machineInherited", { label }),
      machineInheritedDefault: t("machineInheritedDefault"),
      loadingMachine: t("loadingMachine"),
      machineAutoShort: t("machineAutoShort"),
      localMachine: t("localMachine"),
    }),
    [t],
  );
  const opts = useScratchLaunchOptions({
    requestedProjectId,
    formatLauncherError,
    machinePinResetMessage: t("machinePinReset"),
    machineLabels,
    setError,
  });
  const [pending, setPending] = useState(false);
  const filePaste = useImagePaste({
    limits: SCRATCH_FILE_LIMITS,
    disabled: pending,
  });
  const canSubmit =
    opts.optionsReady &&
    !!opts.projectId &&
    !!opts.baseBranch &&
    Boolean(opts.options?.branches.includes(opts.baseBranch)) &&
    !opts.options?.branchesUnavailable &&
    !!opts.runnerId &&
    Boolean(opts.selectedRunner?.enabled && opts.selectedRunner.ready) &&
    (filePaste.files.length === 0 || prompt.trim().length > 0) &&
    !pending;
  const submit = useScratchLaunchSubmit({
    pending,
    setPending,
    canSubmit,
    projectId: opts.projectId,
    baseBranch: opts.baseBranch,
    branchName: opts.branchName,
    workspaceName,
    runnerId: opts.runnerId,
    workMode: opts.workMode,
    reasoningEffort: opts.reasoningEffort,
    linkedTaskId,
    visibility,
    linkedIssueUrl,
    prompt,
    placementSelection: opts.placementSelection,
    productSource,
    attachments,
    files: filePaste.files,
    mcpIds: opts.mcpIds,
    ruleIds: opts.ruleIds,
    agentDefinitionIds: opts.agentDefinitionIds,
    restrictionIds: opts.restrictionIds,
    projectConversation,
    onBusyChange,
    onLaunched,
    formatLauncherError,
    messages: {
      errorGeneric: t("errorGeneric"),
      machinePinReset: t("machinePinReset"),
      launchInterrupted: t("launchInterrupted"),
    },
    setError,
    onResetPinnedPlacement: () => {
      opts.setOptionsState("loading");
      opts.setPlacementSelection("inherit");
    },
  });
  const contextCount =
    filePaste.files.length +
    attachments.length +
    (linkedIssueUrl.trim() ? 1 : 0);

  if (opts.optionsState === "loading" && !opts.options) {
    return (
      <div
        className="rounded-lg border border-line bg-paper px-4 py-5 font-mono text-[12px] text-mute"
        role="status"
      >
        {t("loadingOptions")}
      </div>
    );
  }

  return (
    <form
      ref={formRef}
      className="flex flex-col gap-3"
      onSubmit={submit.handleSubmit}
    >
      <section
        className={
          embedded
            ? undefined
            : "overflow-hidden rounded-[18px] border border-line bg-paper"
        }
      >
        <ScratchWorkspaceHeader
          branchName={opts.branchName}
          hasSelectedProject={Boolean(opts.selectedProject)}
          linkedTaskId={linkedTaskId}
          pending={submit.pending}
          visibility={visibility}
          workspaceName={workspaceName}
          onBranchNameChange={opts.setBranchName}
          onVisibilityChange={setSelectedVisibility}
          onWorkspaceNameChange={setWorkspaceName}
        />
        <ScratchPromptComposerSection
          attachments={attachments}
          canSubmit={canSubmit}
          capabilityCatalog={opts.capabilityCatalog}
          composerAgent={opts.composerAgent}
          embedded={embedded}
          fileInputRef={fileInputRef}
          filePaste={filePaste}
          linkedIssueUrl={linkedIssueUrl}
          options={opts.options}
          optionsReady={opts.optionsReady}
          pending={submit.pending}
          projectConversation={projectConversation}
          prompt={prompt}
          reasoningEffort={opts.reasoningEffort}
          runnerId={opts.runnerId}
          selectedRunner={opts.selectedRunner}
          workMode={opts.workMode}
          onAddAttachment={(kind: AttachmentKind) =>
            setAttachments((c) => [...c, { kind, label: "", value: "" }])
          }
          onLinkedIssueUrlChange={setLinkedIssueUrl}
          onPromptChange={setPrompt}
          onReasoningEffortChange={opts.setReasoningEffort}
          onRemoveAttachment={(index) =>
            setAttachments((c) => c.filter((_, i) => i !== index))
          }
          onRemoveFile={(index) => {
            filePaste.removeFile(index);
            if (fileInputRef.current) fileInputRef.current.value = "";
          }}
          onRequestSubmit={() => formRef.current?.requestSubmit()}
          onRunnerChange={opts.setRunnerId}
          onUpdateAttachment={(index, patch) =>
            setAttachments((c) =>
              c.map((item, i) => (i === index ? { ...item, ...patch } : item)),
            )
          }
          onWorkModeChange={opts.setWorkMode}
        />
        <ScratchWorkspaceFooterBar
          baseBranch={opts.baseBranch}
          capabilityCount={opts.capabilityCount}
          contextCount={contextCount}
          hasSelectablePlacement={opts.hasSelectablePlacement}
          machineSelectOptions={opts.machineSelectOptions}
          options={opts.options}
          optionsReady={opts.optionsReady}
          pending={submit.pending}
          placementSelection={opts.placementSelection}
          projectConversation={projectConversation}
          projectId={opts.projectId}
          readOnlyMachineLabel={opts.readOnlyMachineLabel}
          onBaseBranchChange={opts.setBaseBranch}
          onPlacementChange={(selection) => {
            if (selection === opts.placementSelection) return;
            opts.setOptionsState("loading");
            setError(null);
            opts.setPlacementSelection(selection);
          }}
          onProjectChange={opts.setProjectId}
          onRetryBranches={() => {
            if (submit.pending) return;
            opts.setOptionsState("loading");
            opts.triggerReload();
          }}
        />
      </section>

      <ScratchRunnerCapabilitiesSection
        acceptedRun={submit.acceptedRun}
        agentDefinitionIds={opts.agentDefinitionIds}
        capabilityCount={opts.capabilityCount}
        error={error}
        launchStage={submit.launchStage}
        mcpIds={opts.mcpIds}
        options={opts.options}
        optionsReady={opts.optionsReady}
        optionsState={opts.optionsState}
        pending={submit.pending}
        restrictionIds={opts.restrictionIds}
        ruleIds={opts.ruleIds}
        runnerId={opts.runnerId}
        stoppingAccepted={submit.stoppingAccepted}
        onAbortLaunch={submit.abortLaunch}
        onAgentDefinitionIdsChange={opts.setAgentDefinitionIds}
        onDismissAcceptedRun={() => submit.setAcceptedRun(null)}
        onMcpIdsChange={opts.setMcpIds}
        onOpenRun={submit.openRun}
        onRestrictionIdsChange={opts.setRestrictionIds}
        onRetryOptions={() => {
          setError(null);
          opts.setOptionsState("loading");
          opts.triggerReload();
        }}
        onRuleIdsChange={opts.setRuleIds}
        onStopAcceptedLaunch={() => void submit.stopAcceptedLaunch()}
      />
    </form>
  );
}
