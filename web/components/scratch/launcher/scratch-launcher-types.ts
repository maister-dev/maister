import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { SCRATCH_FILE_LIMITS } from "@/lib/attachments/clipboard-images";

export type AttachmentKind = "issue_url" | "file_path" | "text_note";
export type WorkMode = "auto" | "plan_first" | "manual_approval";
export type ReasoningEffort = "low" | "high" | "extra" | "ultra";

export type ProjectOption = {
  id: string;
  slug: string;
  name: string;
  mainBranch: string;
};

export type RunnerOption = {
  id: string;
  displayLabel: string;
  adapter: string;
  capabilityAgent: AdapterId;
  model: string | null;
  providerKind: string;
  permissionPolicy: string;
  enabled: boolean;
  ready: boolean;
};

export type CapabilityOption = {
  id: string;
  recordId: string;
  kind: string;
  label: string;
  source: string;
  enforceability: string;
  selectedByDefault: boolean;
  agents: unknown;
};

export type PlacementHostChoice = {
  id: string;
  displayName: string;
  kind?: string;
  ready?: boolean;
};

export type ScratchPlacementOptions = {
  policy: TaskLaunchPlacementPolicy | null;
  inherited: boolean;
  autoPlacementEnabled: boolean;
  defaultExecutionHostId: string | null;
  choices: PlacementHostChoice[];
};

export type LaunchOptions = {
  machine: {
    id: string;
    label: string;
    readOnly: boolean;
  };
  placement?: ScratchPlacementOptions;
  projects: ProjectOption[];
  selectedProjectId: string | null;
  defaultBaseBranch?: string | null;
  branchesUnavailable?: boolean;
  defaultScratchBranch?: string;
  defaultRunnerId?: string | null;
  branches: string[];
  runners: RunnerOption[];
  workModes: Array<{
    id: WorkMode;
    label: string;
    selectedByDefault: boolean;
  }>;
  reasoningEfforts: Array<{
    id: ReasoningEffort;
    label: string;
    selectedByDefault: boolean;
  }>;
  capabilities: {
    mcps: CapabilityOption[];
    skills: CapabilityOption[];
    rules: CapabilityOption[];
    agentDefinitions: CapabilityOption[];
    restrictions: CapabilityOption[];
    defaultSelectedMcpIds: string[];
  };
};

export type AttachmentInput = {
  kind: AttachmentKind;
  label: string;
  value: string;
};

export type ScratchLaunchResponse = {
  runId: string;
  dialogUrl?: string;
};

export type ScratchLauncherProps = {
  initialProjectId?: string | null;
  linkedTaskId?: string;
  projectConversation?: boolean;
  initialPrompt?: string;
  productSource?: { revisionId: string; targetId: string };
  onBusyChange?: (busy: boolean) => void;
  onLaunched?: (response: ScratchLaunchResponse) => void;
  // embedded: rendered inside the launch modal, which already supplies the
  // panel chrome — drop the launcher's own shell/border so it reads as one
  // panel, not a panel nested in a panel.
  embedded?: boolean;
};

export const SCRATCH_STRIP_LIMITS = {
  maxFiles: SCRATCH_FILE_LIMITS.maxFiles,
  maxFileMiB: SCRATCH_FILE_LIMITS.maxFileBytes / (1024 * 1024),
  maxTotalMiB: SCRATCH_FILE_LIMITS.maxTotalBytes / (1024 * 1024),
} as const;

export const commandBand =
  "bg-[color-mix(in_oklab,var(--ivory)_55%,var(--paper))]";

export const contextPill =
  "inline-flex h-8 min-w-0 items-center gap-2 rounded-full border border-transparent bg-transparent px-2.5 text-[13px] font-medium text-mute transition hover:border-line-soft hover:bg-paper hover:text-ink";

export const summaryButton =
  "flex min-h-10 cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-3 py-2 font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-2 transition hover:bg-ivory hover:text-amber [&::-webkit-details-marker]:hidden";

export function selectedDefaults(
  options: readonly CapabilityOption[],
): string[] {
  return options
    .filter((option) => option.selectedByDefault)
    .map((option) => option.id);
}

export function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

export function selectedCount(...lists: readonly string[][]): number {
  return lists.reduce((sum, list) => sum + list.length, 0);
}

export function deriveMachineSelectOptions(
  placement: ScratchPlacementOptions | undefined,
  labels: {
    machineAuto: string;
    machineInherited: (label: string) => string;
    machineInheritedDefault: string;
  },
): Array<{ value: string; label: string }> {
  if (!placement) return [];
  const defaultHost = placement.defaultExecutionHostId
    ? placement.choices.find(
        (choice) => choice.id === placement.defaultExecutionHostId,
      )
    : null;
  const inheritedLabel = placement.autoPlacementEnabled
    ? labels.machineInherited(labels.machineAuto)
    : defaultHost
      ? labels.machineInherited(defaultHost.displayName)
      : labels.machineInheritedDefault;
  const suppressAnyEligible =
    placement.autoPlacementEnabled && !placement.defaultExecutionHostId;

  return [
    { value: "inherit", label: inheritedLabel },
    ...(suppressAnyEligible
      ? []
      : [{ value: "anyEligible", label: labels.machineAuto }]),
    ...placement.choices.map((choice) => ({
      value: `pinned:${choice.id}`,
      label: choice.displayName,
    })),
  ];
}

export function deriveReadOnlyMachineLabel(
  currentMachine: LaunchOptions["machine"] | null,
  optionsState: "loading" | "ready" | "failed",
  labels: {
    loadingMachine: string;
    machineAutoShort: string;
    localMachine: string;
  },
): string {
  if (!currentMachine) {
    return optionsState === "loading" ? labels.loadingMachine : "—";
  }
  if (currentMachine.id === "auto" || currentMachine.label === "Auto") {
    return labels.machineAutoShort;
  }
  if (
    currentMachine.id === "local" ||
    currentMachine.label === "Local machine"
  ) {
    return labels.localMachine;
  }

  return currentMachine.label;
}
