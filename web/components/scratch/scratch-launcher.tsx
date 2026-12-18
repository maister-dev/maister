"use client";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type { LaunchStage } from "@/lib/runs/launch-progress";
import type { ReactElement } from "react";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";

import { LockClosedIcon, UsersIcon } from "@heroicons/react/24/outline";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useRouter, useSearchParams } from "next/navigation";
import clsx from "clsx";

import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { CapabilityComposer } from "@/components/capabilities/capability-composer";
import { PastedImageStrip } from "@/components/attachments/pasted-image-strip";
import { useImagePaste } from "@/components/attachments/use-image-paste";
import { McpSelect } from "@/components/mcp/mcp-select";
import { ADAPTER_UI } from "@/lib/acp-runners/adapter-ui";
import {
  apiErrorText,
  readApiErrorBody,
  type ApiErrorBody,
} from "@/lib/api-error";
import { SCRATCH_FILE_LIMITS } from "@/lib/attachments/clipboard-images";
import { buildMultipartOrJsonInit } from "@/lib/attachments/multipart-client";
import { readLaunchStream } from "@/lib/runs/launch-progress";
import {
  errorText,
  requestUuid,
  stableScratchFilesFingerprint,
} from "@/lib/scratch-runs/dialog";
import { useLatestRef } from "@/lib/use-latest-ref";
import {
  PRODUCT_PROJECT_CONVERSATIONS_CHANGED,
  SCRATCH_VISIBILITIES,
} from "@/lib/scratch-runs/visibility-contract";

type AttachmentKind = "issue_url" | "file_path" | "text_note";
type WorkMode = "auto" | "plan_first" | "manual_approval";
type ReasoningEffort = "low" | "high" | "extra" | "ultra";

type ProjectOption = {
  id: string;
  slug: string;
  name: string;
  mainBranch: string;
};

type RunnerOption = {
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

type CapabilityOption = {
  id: string;
  recordId: string;
  kind: string;
  label: string;
  source: string;
  enforceability: string;
  selectedByDefault: boolean;
  agents: unknown;
};

type PlacementHostChoice = {
  id: string;
  displayName: string;
  kind?: string;
  ready?: boolean;
};

type LaunchOptions = {
  machine: {
    id: string;
    label: string;
    readOnly: boolean;
  };
  placement?: {
    policy: TaskLaunchPlacementPolicy | null;
    inherited: boolean;
    autoPlacementEnabled: boolean;
    defaultExecutionHostId: string | null;
    choices: PlacementHostChoice[];
  };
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

type AttachmentInput = {
  kind: AttachmentKind;
  label: string;
  value: string;
};

type ScratchLaunchResponse = {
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

const SCRATCH_STRIP_LIMITS = {
  maxFiles: SCRATCH_FILE_LIMITS.maxFiles,
  maxFileMiB: SCRATCH_FILE_LIMITS.maxFileBytes / (1024 * 1024),
  maxTotalMiB: SCRATCH_FILE_LIMITS.maxTotalBytes / (1024 * 1024),
} as const;

const commandBand = "bg-[color-mix(in_oklab,var(--ivory)_55%,var(--paper))]";

const contextPill =
  "inline-flex h-8 min-w-0 items-center gap-2 rounded-full border border-transparent bg-transparent px-2.5 text-[13px] font-medium text-mute transition hover:border-line-soft hover:bg-paper hover:text-ink";
const summaryButton =
  "flex min-h-10 cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-3 py-2 font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-2 transition hover:bg-ivory hover:text-amber [&::-webkit-details-marker]:hidden";

function selectedDefaults(options: readonly CapabilityOption[]): string[] {
  return options
    .filter((option) => option.selectedByDefault)
    .map((option) => option.id);
}

function toggleId(list: readonly string[], id: string): string[] {
  return list.includes(id) ? list.filter((item) => item !== id) : [...list, id];
}

function selectedCount(...lists: readonly string[][]): number {
  return lists.reduce((sum, list) => sum + list.length, 0);
}

function PaperclipIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-[18px] w-[18px]"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.8"
      viewBox="0 0 24 24"
    >
      <path d="m21.4 11.4-9.7 9.7a5.8 5.8 0 0 1-8.2-8.2l10.4-10.4a3.9 3.9 0 0 1 5.5 5.5L9.7 17.7a2 2 0 1 1-2.8-2.8l8.9-8.9" />
    </svg>
  );
}

function ArrowUpIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-5 w-5"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </svg>
  );
}

function BranchIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <path d="M6 3v12" />
      <path d="M18 9a3 3 0 1 0-3-3" />
      <path d="M6 15a3 3 0 1 0 3 3" />
      <path d="M18 9c0 3.5-2.7 5-6 5H9" />
    </svg>
  );
}

function ProjectIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H10l2 2h6.5A2.5 2.5 0 0 1 21 8.5v8A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z" />
    </svg>
  );
}

function MachineIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <rect height="12" rx="2" width="18" x="3" y="4" />
      <path d="M8 20h8" />
      <path d="M12 16v4" />
    </svg>
  );
}

function CapabilityIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.7"
      viewBox="0 0 24 24"
    >
      <rect height="7" rx="1.5" width="7" x="3" y="3" />
      <rect height="7" rx="1.5" width="7" x="14" y="3" />
      <rect height="7" rx="1.5" width="7" x="3" y="14" />
      <rect height="7" rx="1.5" width="7" x="14" y="14" />
    </svg>
  );
}

function AgentMark({
  agent,
}: {
  agent: RunnerOption["capabilityAgent"];
}): ReactElement {
  const ui = ADAPTER_UI[agent];

  return (
    <span
      aria-hidden="true"
      className={clsx(
        "inline-flex h-5 w-5 items-center justify-center rounded-full font-mono text-[11px] font-semibold",
        ui.markClass,
      )}
    >
      {ui.mark}
    </span>
  );
}

function CapabilityGroup({
  label,
  options,
  selectedIds,
  onToggle,
  readOnly,
  disabled,
  note,
}: {
  label: string;
  options: CapabilityOption[];
  selectedIds?: string[];
  onToggle?: (id: string) => void;
  // readOnly: the selection is not user-controlled (scratch skills are always
  // broad, FR-C3) — every option is shown as included and cannot be toggled.
  readOnly?: boolean;
  disabled?: boolean;
  note?: string;
}): ReactElement | null {
  if (options.length === 0) return null;

  return (
    <details className="rounded-lg border border-line bg-paper">
      <summary className={summaryButton}>
        <span>{label}</span>
        <span className="rounded-full bg-ivory px-2 py-0.5 text-[10px] text-mute">
          {readOnly
            ? options.length
            : `${selectedIds?.length ?? 0}/${options.length}`}
        </span>
      </summary>
      <div className="border-t border-line-soft p-1.5">
        {note ? (
          <p className="px-1.5 pb-1 font-mono text-[10px] leading-snug text-mute">
            {note}
          </p>
        ) : null}
        {options.map((option) => (
          <CheckboxField
            key={option.id}
            aria-label={option.label}
            disabled={readOnly || disabled}
            isSelected={readOnly || (selectedIds?.includes(option.id) ?? false)}
            onChange={() => {
              if (!readOnly && !disabled) onToggle?.(option.id);
            }}
          >
            <span className="block truncate font-semibold text-ink">
              {option.label}
            </span>
            <span className="block truncate font-mono text-[10.5px] text-mute">
              {option.source} · {option.enforceability}
            </span>
          </CheckboxField>
        ))}
      </div>
    </details>
  );
}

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
  const common = useTranslations("common");
  const tApiErrors = useTranslations("apiErrors");
  const workspace = useTranslations("productWorkspace");
  const router = useRouter();
  const searchParams = useSearchParams();
  const routeProjectId = searchParams.get("projectId");
  const requestedProjectId = initialProjectId ?? routeProjectId ?? "";

  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [optionsState, setOptionsState] = useState<
    "loading" | "ready" | "failed"
  >("loading");
  const [reloadOptions, setReloadOptions] = useState(0);
  const [pending, setPending] = useState(false);
  const [selectedVisibility, setSelectedVisibility] =
    useState<ScratchVisibility>("private");
  const visibility = linkedTaskId ? "project" : selectedVisibility;
  const visibilityHintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState(requestedProjectId);
  const [placementSelection, setPlacementSelection] =
    useState<string>("inherit");
  const [workspaceName, setWorkspaceName] = useState("");
  const [baseBranch, setBaseBranch] = useState("");
  const [branchName, setBranchName] = useState("");
  const [runnerId, setRunnerId] = useState("");
  const [workMode, setWorkMode] = useState<WorkMode>("auto");
  const [reasoningEffort, setReasoningEffort] =
    useState<ReasoningEffort>("high");
  const [linkedIssueUrl, setLinkedIssueUrl] = useState("");
  const [prompt, setPrompt] = useState(initialPrompt);
  const [attachments, setAttachments] = useState<AttachmentInput[]>([]);
  const filePaste = useImagePaste({
    limits: SCRATCH_FILE_LIMITS,
    disabled: pending,
  });
  const { files } = filePaste;
  const launchIntent = useRef<{
    kind: "launchKey" | "requestId";
    key: string;
    fingerprint: string;
  } | null>(null);
  const [mcpIds, setMcpIds] = useState<string[]>([]);
  const [ruleIds, setRuleIds] = useState<string[]>([]);
  const [agentDefinitionIds, setAgentDefinitionIds] = useState<string[]>([]);
  const [restrictionIds, setRestrictionIds] = useState<string[]>([]);
  const [launchStage, setLaunchStage] = useState<LaunchStage | null>(null);
  const [acceptedRun, setAcceptedRun] = useState<ScratchLaunchResponse | null>(
    null,
  );
  const [stoppingAccepted, setStoppingAccepted] = useState(false);
  const launchAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const openedRunIdRef = useRef<string | null>(null);
  const lastLoadedProjectIdRef = useRef<string | null>(null);
  const skipNextFetchKeyRef = useRef<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const tRef = useLatestRef(t);
  const tApiErrorsRef = useLatestRef(tApiErrors);
  const onBusyChangeRef = useLatestRef(onBusyChange);
  const busy = pending || stoppingAccepted;

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      launchAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    onBusyChangeRef.current?.(busy);

    return () => {
      if (busy) onBusyChangeRef.current?.(false);
    };
  }, [busy, onBusyChangeRef]);

  function formatLauncherError(body: ApiErrorBody): string {
    const scratchKey = errorText(body);

    return scratchKey !== "errorGeneric"
      ? tRef.current(scratchKey)
      : apiErrorText(body, tApiErrorsRef.current);
  }
  const formatLauncherErrorRef = useLatestRef(formatLauncherError);

  // The mount, and every project switch, reloads the launch options and resets placement to project default.
  const [optionsProjectId, setOptionsProjectId] = useState(projectId);

  if (optionsProjectId !== projectId) {
    setOptionsProjectId(projectId);
    setPlacementSelection("inherit");
    setOptionsState("loading");
    setError(null);
  }

  useEffect(() => {
    const fetchKey = `${projectId}\0${placementSelection}\0${reloadOptions}`;

    if (skipNextFetchKeyRef.current === fetchKey) {
      skipNextFetchKeyRef.current = null;

      return;
    }
    skipNextFetchKeyRef.current = null;

    const controller = new AbortController();
    const params = new URLSearchParams();

    if (projectId) params.set("projectId", projectId);
    if (placementSelection === "anyEligible") {
      params.set("placementKind", "anyEligible");
    } else if (placementSelection.startsWith("pinned:")) {
      params.set("placementKind", "pinned");
      params.set("executionHostId", placementSelection.slice("pinned:".length));
    }
    const qs = params.toString();
    const query = qs ? `?${qs}` : "";

    fetch(`/api/scratch-runs/launch-options${query}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          const body = await readApiErrorBody(response);
          const reason = body?.details?.reason ?? body?.reason;

          if (
            response.status === 409 &&
            reason === "host_ineligible" &&
            placementSelection.startsWith("pinned:")
          ) {
            return { resetPinned: true as const };
          }

          throw new Error(formatLauncherErrorRef.current(body));
        }

        return {
          resetPinned: false as const,
          payload: (await response.json()) as LaunchOptions,
        };
      })
      .then((outcome) => {
        if (controller.signal.aborted) return;
        if (outcome.resetPinned) {
          setError(tRef.current("machinePinReset"));
          setOptionsState("loading");
          setPlacementSelection("inherit");

          return;
        }
        const { payload } = outcome;
        const nextProjectId = payload.selectedProjectId ?? "";

        if (projectId && nextProjectId !== projectId) {
          setOptionsState("failed");

          return;
        }
        const sameProject =
          lastLoadedProjectIdRef.current !== null &&
          lastLoadedProjectIdRef.current === nextProjectId;

        lastLoadedProjectIdRef.current = nextProjectId;
        if (!projectId && nextProjectId) {
          skipNextFetchKeyRef.current = `${nextProjectId}\0${placementSelection}\0${reloadOptions}`;
          setOptionsProjectId(nextProjectId);
        }
        setOptions(payload);
        setOptionsState("ready");
        setProjectId(nextProjectId);
        setBaseBranch((current) =>
          sameProject &&
          current &&
          (payload.branchesUnavailable || payload.branches.includes(current))
            ? current
            : payload.defaultBaseBranch &&
                payload.branches.includes(payload.defaultBaseBranch)
              ? payload.defaultBaseBranch
              : (payload.branches[0] ?? ""),
        );
        setRunnerId((current) =>
          sameProject &&
          current &&
          payload.runners.some(
            (runner) => runner.id === current && runner.enabled && runner.ready,
          )
            ? current
            : (payload.defaultRunnerId ?? ""),
        );
        if (!sameProject) {
          setBranchName("");
          setWorkMode(
            payload.workModes.find((option) => option.selectedByDefault)?.id ??
              "auto",
          );
          setReasoningEffort(
            payload.reasoningEfforts.find((option) => option.selectedByDefault)
              ?.id ?? "high",
          );
          setMcpIds(payload.capabilities.defaultSelectedMcpIds);
          setRuleIds(selectedDefaults(payload.capabilities.rules));
          setAgentDefinitionIds(
            selectedDefaults(payload.capabilities.agentDefinitions),
          );
          setRestrictionIds(
            selectedDefaults(payload.capabilities.restrictions),
          );
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setOptionsState("failed");
        setError(err instanceof Error && err.message ? err.message : null);
      });

    return () => controller.abort();
  }, [
    projectId,
    placementSelection,
    reloadOptions,
    formatLauncherErrorRef,
    tRef,
  ]);

  const optionsReady =
    optionsState === "ready" && options?.selectedProjectId === projectId;

  const selectedProject = useMemo(
    () => options?.projects.find((project) => project.id === projectId) ?? null,
    [options?.projects, projectId],
  );
  const selectedRunner = useMemo(
    () => options?.runners.find((runner) => runner.id === runnerId) ?? null,
    [options?.runners, runnerId],
  );
  // FR-D: static capability catalog for the composer's autocomplete, per the
  // selected runner (re-fetched on project/runner switch — FR-D10).
  const composerAgent: AdapterId = selectedRunner?.capabilityAgent ?? "claude";
  const [capabilityCatalog, setCapabilityCatalog] = useState<
    ProjectCapabilityCatalogEntry[]
  >([]);

  // No project, no catalog.
  if (!selectedProject?.slug && capabilityCatalog.length > 0) {
    setCapabilityCatalog([]);
  }

  useEffect(() => {
    const slug = selectedProject?.slug;

    if (!slug) return;
    const ctrl = new AbortController();

    fetch(
      `/api/projects/${encodeURIComponent(slug)}/capability-catalog?agent=${encodeURIComponent(composerAgent)}`,
      { signal: ctrl.signal },
    )
      .then((res) => (res.ok ? res.json() : { capabilities: [] }))
      .then((payload: { capabilities?: ProjectCapabilityCatalogEntry[] }) => {
        if (ctrl.signal.aborted) return;
        setCapabilityCatalog(payload.capabilities ?? []);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setCapabilityCatalog([]);
      });

    return () => ctrl.abort();
  }, [selectedProject?.slug, composerAgent]);
  const contextCount =
    files.length + attachments.length + (linkedIssueUrl.trim() ? 1 : 0);
  // Count everything that materializes into the run: the user-selectable
  // capabilities plus every project skill (scratch always materializes all of
  // them, broad, FR-C3). Excluding skills made the count read 0 whenever a run
  // carried only package skills, which reads as "nothing attached".
  const capabilityCount =
    selectedCount(mcpIds, ruleIds, agentDefinitionIds, restrictionIds) +
    (options?.capabilities.skills.length ?? 0);
  const canSubmit =
    optionsReady &&
    !!projectId &&
    !!baseBranch &&
    options.branches.includes(baseBranch) &&
    !options.branchesUnavailable &&
    !!runnerId &&
    Boolean(selectedRunner?.enabled && selectedRunner.ready) &&
    (files.length === 0 || prompt.trim().length > 0) &&
    !pending;

  const [adoptedProjectId, setAdoptedProjectId] = useState(requestedProjectId);

  if (adoptedProjectId !== requestedProjectId) {
    setAdoptedProjectId(requestedProjectId);
    setProjectId(requestedProjectId);
  }

  function addAttachment(kind: AttachmentKind): void {
    setAttachments((current) => [...current, { kind, label: "", value: "" }]);
  }

  function updateAttachment(
    index: number,
    patch: Partial<AttachmentInput>,
  ): void {
    setAttachments((current) =>
      current.map((attachment, itemIndex) =>
        itemIndex === index ? { ...attachment, ...patch } : attachment,
      ),
    );
  }

  function removeAttachment(index: number): void {
    setAttachments((current) =>
      current.filter((_, itemIndex) => itemIndex !== index),
    );
  }

  function removeFile(index: number): void {
    filePaste.removeFile(index);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  const placement =
    options?.selectedProjectId === projectId ? options.placement : undefined;
  const hasSelectablePlacement = Boolean(
    placement &&
    (placement.choices.length > 0 || placement.autoPlacementEnabled),
  );
  const machineSelectOptions = useMemo(() => {
    if (!placement) return [];
    const defaultHost = placement.defaultExecutionHostId
      ? placement.choices.find(
          (choice) => choice.id === placement.defaultExecutionHostId,
        )
      : null;
    const inheritedLabel = placement.autoPlacementEnabled
      ? t("machineInherited", { label: t("machineAuto") })
      : defaultHost
        ? t("machineInherited", { label: defaultHost.displayName })
        : t("machineInheritedDefault");
    const suppressAnyEligible =
      placement.autoPlacementEnabled && !placement.defaultExecutionHostId;

    return [
      { value: "inherit", label: inheritedLabel },
      ...(suppressAnyEligible
        ? []
        : [{ value: "anyEligible", label: t("machineAuto") }]),
      ...placement.choices.map((choice) => ({
        value: `pinned:${choice.id}`,
        label: choice.displayName,
      })),
    ];
  }, [placement, t]);
  const matchesProject = (options?.selectedProjectId ?? "") === projectId;
  const currentMachine = matchesProject ? (options?.machine ?? null) : null;
  const readOnlyMachineLabel = !currentMachine
    ? optionsState === "loading"
      ? t("loadingMachine")
      : "—"
    : currentMachine.id === "auto" || currentMachine.label === "Auto"
      ? t("machineAutoShort")
      : currentMachine.id === "local" ||
          currentMachine.label === "Local machine"
        ? t("localMachine")
        : currentMachine.label;

  function openRun(result: ScratchLaunchResponse): void {
    if (!mountedRef.current || openedRunIdRef.current === result.runId) return;
    openedRunIdRef.current = result.runId;
    launchIntent.current = null;
    setAcceptedRun(null);
    if (onLaunched) {
      onLaunched(result);
    } else {
      router.push(result.dialogUrl ?? `/scratch-runs/${result.runId}`);
    }
    window.dispatchEvent(new Event(PRODUCT_PROJECT_CONVERSATIONS_CHANGED));
    router.refresh();
  }

  async function stopAcceptedLaunch(): Promise<void> {
    if (!acceptedRun || stoppingAccepted) return;
    const target = acceptedRun;

    setStoppingAccepted(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/scratch-runs/${encodeURIComponent(target.runId)}/stop`,
        { method: "POST" },
      );

      if (!mountedRef.current) return;
      if (!response.ok) {
        setError(formatLauncherError(await readApiErrorBody(response)));
      } else {
        launchIntent.current = null;
        openRun(target);
      }
    } catch {
      if (mountedRef.current) setError(t("errorGeneric"));
    } finally {
      if (mountedRef.current) setStoppingAccepted(false);
    }
  }

  async function handleSubmit(
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    if (submittingRef.current || !canSubmit) return;
    submittingRef.current = true;
    openedRunIdRef.current = null;
    setPending(true);
    setError(null);
    setAcceptedRun(null);

    const cleanedAttachments = attachments
      .map((attachment) => ({
        kind: attachment.kind,
        label: attachment.label.trim() || undefined,
        value: attachment.value.trim(),
      }))
      .filter((attachment) => attachment.value.length > 0);

    const explicitPlacement: TaskLaunchPlacementPolicy | undefined =
      placementSelection === "anyEligible"
        ? { kind: "anyEligible" }
        : placementSelection.startsWith("pinned:")
          ? {
              kind: "pinned",
              executionHostId: placementSelection.slice("pinned:".length),
            }
          : undefined;

    try {
      const input = {
        projectId,
        baseBranch,
        branchName:
          visibility === "project" ? branchName.trim() || undefined : undefined,
        name: workspaceName.trim() || undefined,
        runnerId,
        workMode,
        reasoningEffort,
        linkedTaskId,
        visibility,
        linkedIssueUrl: linkedIssueUrl.trim() || undefined,
        prompt: prompt.trim(),
        ...(explicitPlacement ? { placement: explicitPlacement } : {}),
        ...(productSource ? { productSource } : {}),
        attachments: cleanedAttachments,
        capabilities: {
          // skillIds omitted: scratch materializes ALL project skills (broad,
          // FR-C3); a submitted selection is ignored, so we do not send one.
          mcpIds,
          ruleIds,
          agentDefinitionIds,
          restrictionIds,
        },
      };
      const draftFingerprint = `${JSON.stringify(input)}::${stableScratchFilesFingerprint(files)}`;
      const intentKind: "launchKey" | "requestId" = projectConversation
        ? "launchKey"
        : "requestId";

      if (
        launchIntent.current?.kind !== intentKind ||
        launchIntent.current.fingerprint !== draftFingerprint
      ) {
        launchIntent.current = {
          kind: intentKind,
          key: requestUuid(),
          fingerprint: draftFingerprint,
        };
      }
      const launchPayload =
        intentKind === "launchKey"
          ? { ...input, launchKey: launchIntent.current.key }
          : { ...input, requestId: launchIntent.current.key };
      const requestInit = buildMultipartOrJsonInit(launchPayload, files);
      const controller = new AbortController();

      launchAbortRef.current = controller;
      setLaunchStage("precondition");

      const response = await fetch("/api/scratch-runs", {
        ...requestInit,
        signal: controller.signal,
      });

      // A pre-stream precondition failure short-circuits to a JSON error with
      // its HTTP status; only the staged launch is `text/event-stream`.
      if (!mountedRef.current) return;
      if (
        !(response.headers.get("content-type") ?? "").includes(
          "text/event-stream",
        )
      ) {
        const body = await readApiErrorBody(response);
        if (!mountedRef.current) return;
        const reason = body?.details?.reason ?? body?.reason;

        if (
          response.status === 409 &&
          reason === "host_ineligible" &&
          placementSelection.startsWith("pinned:")
        ) {
          setError(t("machinePinReset"));
          setOptionsState("loading");
          setPlacementSelection("inherit");
        } else {
          setError(formatLauncherError(body));
        }

        return;
      }

      const streamed = await readLaunchStream<ScratchLaunchResponse>(
        response,
        (stage, event) => {
          if (!mountedRef.current) return;
          setLaunchStage(stage);
          if (event.runId) {
            const committed: ScratchLaunchResponse = {
              runId: event.runId,
              dialogUrl: event.dialogUrl ?? `/scratch-runs/${event.runId}`,
            };

            setAcceptedRun(committed);
            if (stage === "session_ready") {
              openRun(committed);
            }
          }
        },
      );

      if (!mountedRef.current || openedRunIdRef.current !== null) return;
      if (streamed.error) {
        setError(formatLauncherError(streamed.error));

        return;
      }
      if (!streamed.result) {
        setError(t("launchInterrupted"));

        return;
      }

      openRun(streamed.result);
    } catch {
      // A pre-commit user cancel (abort) GCs server-side; surface nothing.
      if (mountedRef.current && !launchAbortRef.current?.signal.aborted) {
        setError(t("errorGeneric"));
      }
    } finally {
      submittingRef.current = false;
      launchAbortRef.current = null;
      if (mountedRef.current) {
        setLaunchStage(null);
        setPending(false);
      }
    }
  }

  if (optionsState === "loading" && !options) {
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
    <form ref={formRef} className="flex flex-col gap-3" onSubmit={handleSubmit}>
      <section
        className={
          embedded
            ? undefined
            : "overflow-hidden rounded-[18px] border border-line bg-paper"
        }
      >
        <div
          className={clsx(
            commandBand,
            "flex flex-col gap-3 p-4 pb-3 md:flex-row md:items-center",
          )}
        >
          <TextField
            aria-label={t("workspaceName")}
            isDisabled={pending}
            placeholder={t("workspaceNamePlaceholder")}
            size="sm"
            value={workspaceName}
            onChange={(nextValue) => setWorkspaceName(nextValue)}
          />
          <TextField
            aria-label={t("branchName")}
            isDisabled={pending || visibility === "private"}
            placeholder={
              visibility === "private"
                ? t("privateBranchName")
                : selectedProject
                  ? t("branchNamePlaceholder")
                  : t("optional")
            }
            size="sm"
            spellCheck={false}
            value={branchName}
            onChange={(nextValue) => setBranchName(nextValue)}
          />
        </div>

        <fieldset
          aria-describedby={visibilityHintId}
          className="mx-4 mt-3 min-w-0 space-y-1"
        >
          <legend className="mb-1 text-xs font-semibold text-ink-2">
            {t("visibility.label")}
          </legend>
          <div className="inline-flex flex-wrap gap-1 rounded-lg border border-line-soft bg-ivory p-1">
            {SCRATCH_VISIBILITIES.map((option) => {
              const Icon = option === "private" ? LockClosedIcon : UsersIcon;

              return (
                <Button
                  key={option}
                  aria-pressed={visibility === option}
                  className="aria-pressed:bg-paper aria-pressed:text-ink"
                  isDisabled={pending || Boolean(linkedTaskId)}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onPress={() => setSelectedVisibility(option)}
                >
                  <Icon aria-hidden="true" className="size-4" />
                  {t(`visibility.${option}`)}
                </Button>
              );
            })}
          </div>
          <p className="text-xs text-mute" id={visibilityHintId}>
            {t(
              linkedTaskId
                ? "visibility.linkedLockedHint"
                : visibility === "private"
                  ? "visibility.privateHint"
                  : "visibility.projectHint",
            )}
          </p>
        </fieldset>

        {projectConversation && !prompt.trim() ? (
          <div className="flex flex-wrap gap-2 px-4 pt-3">
            {[workspace("suggestReview"), workspace("suggestPlan")].map(
              (suggestion) => (
                <Button
                  key={suggestion}
                  isDisabled={pending}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => setPrompt(suggestion)}
                >
                  {suggestion}
                </Button>
              ),
            )}
          </div>
        ) : null}
        <div
          className={clsx(
            "m-4 flex min-h-[280px] flex-col p-3",
            !embedded && "rounded-[18px] border border-line-soft bg-paper-warm",
            filePaste.isDragging && "ring-2 ring-amber",
          )}
          onDragLeave={filePaste.handleDragLeave}
          onDragOver={filePaste.handleDragOver}
          onDrop={filePaste.handleDrop}
          onPaste={filePaste.handlePaste}
        >
          {files.length > 0 ||
          filePaste.errorReason !== null ||
          attachments.length > 0 ||
          linkedIssueUrl.trim() ? (
            <div className="mb-3 flex flex-col gap-2 overflow-y-auto pr-1">
              <PastedImageStrip
                disabled={pending}
                errorReason={filePaste.errorReason}
                files={files}
                limits={SCRATCH_STRIP_LIMITS}
                previews={filePaste.previews}
                onDismissError={filePaste.clearError}
                onRemove={removeFile}
              />

              {linkedIssueUrl.trim() ? (
                <div className="grid gap-2 rounded-lg border border-line-soft bg-paper p-2 md:grid-cols-[120px_1fr_auto]">
                  <span className="self-center rounded-full bg-ivory px-2 py-1 font-mono text-[10.5px] font-semibold text-mute">
                    {t("linkedIssue")}
                  </span>
                  <TextField
                    aria-label={t("linkedIssue")}
                    isDisabled={pending}
                    placeholder="https://github.com/org/repo/issues/123"
                    size="sm"
                    type="url"
                    value={linkedIssueUrl}
                    onChange={(nextValue) => setLinkedIssueUrl(nextValue)}
                  />
                  <Button
                    disabled={pending}
                    size="sm"
                    type="button"
                    variant="ghost"
                    onClick={() => setLinkedIssueUrl("")}
                  >
                    {t("remove")}
                  </Button>
                </div>
              ) : null}

              {attachments.map((attachment, index) => (
                <div
                  key={`${attachment.kind}-${index}`}
                  className="grid gap-2 rounded-lg border border-line-soft bg-paper p-2 md:grid-cols-[112px_1fr_1.4fr_auto]"
                >
                  <SelectField
                    aria-label={t("attachment")}
                    disabled={pending}
                    options={[
                      {
                        value: "issue_url",
                        label: t("attachmentKind.issue_url"),
                      },
                      {
                        value: "file_path",
                        label: t("attachmentKind.file_path"),
                      },
                      {
                        value: "text_note",
                        label: t("attachmentKind.text_note"),
                      },
                    ]}
                    size="sm"
                    value={attachment.kind}
                    onChange={(nextValue) =>
                      updateAttachment(index, {
                        kind: nextValue as AttachmentKind,
                      })
                    }
                  />
                  <TextField
                    aria-label={t("attachmentLabel")}
                    isDisabled={pending}
                    placeholder={t("attachmentLabel")}
                    size="sm"
                    value={attachment.label}
                    onChange={(nextValue) =>
                      updateAttachment(index, { label: nextValue })
                    }
                  />
                  <TextField
                    aria-label={t("attachmentValue")}
                    isDisabled={pending}
                    placeholder={t("attachmentValue")}
                    size="sm"
                    value={attachment.value}
                    onChange={(nextValue) =>
                      updateAttachment(index, { value: nextValue })
                    }
                  />
                  <Button
                    disabled={pending}
                    size="sm"
                    type="button"
                    variant="ghost"
                    onClick={() => removeAttachment(index)}
                  >
                    {t("remove")}
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          <CapabilityComposer
            agent={composerAgent}
            ariaLabel={t("prompt")}
            catalog={capabilityCatalog}
            className="min-h-[180px] flex-1 text-[16px] leading-[1.45] text-ink"
            disabled={pending}
            labels={{
              placeholder: t("promptPlaceholder"),
              unsupportedBadge: t("composerUnsupported"),
            }}
            testId="scratch-composer"
            value={prompt}
            onChange={(nextValue) => {
              filePaste.clearError();
              setPrompt(nextValue);
            }}
            onDropFiles={(dropped) => void filePaste.addFiles(dropped, "drop")}
            onPasteFiles={(pasted) => void filePaste.addFiles(pasted, "paste")}
            onSubmitShortcut={() => {
              if (canSubmit) formRef.current?.requestSubmit();
            }}
          />

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {optionsReady && selectedRunner ? (
                  <AgentMark agent={selectedRunner.capabilityAgent} />
                ) : null}
                <SelectField
                  aria-label={t("runner")}
                  className="max-w-[260px]"
                  disabled={!optionsReady || pending}
                  options={(optionsReady ? options.runners : []).map(
                    (runner) => ({
                      value: runner.id,
                      label: runner.ready
                        ? runner.displayLabel
                        : t("runnerUnavailable", {
                            label: runner.displayLabel,
                          }),
                      disabled: !runner.enabled || !runner.ready,
                    }),
                  )}
                  size="sm"
                  value={optionsReady ? runnerId : ""}
                  onChange={setRunnerId}
                />
              </div>
              <SelectField
                aria-label={t("workMode")}
                disabled={pending}
                options={(options?.workModes ?? []).map((mode) => ({
                  value: mode.id,
                  label: mode.label,
                }))}
                size="sm"
                value={workMode}
                onChange={(nextValue) => setWorkMode(nextValue as WorkMode)}
              />
            </div>

            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                multiple
                aria-hidden="true"
                aria-label={t("files")}
                className="sr-only"
                disabled={pending}
                tabIndex={-1}
                type="file"
                onChange={(event) => {
                  const picked = event.currentTarget.files;

                  if (picked && picked.length > 0) {
                    void filePaste.addFiles(picked, "picker");
                  }
                  event.currentTarget.value = "";
                }}
              />
              <Button
                aria-label={t("attachment")}
                disabled={pending}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => fileInputRef.current?.click()}
              >
                <PaperclipIcon />
              </Button>
              <Button
                aria-label={t("linkedIssue")}
                disabled={pending}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() =>
                  setLinkedIssueUrl((current) =>
                    current.trim() ? current : "https://",
                  )
                }
              >
                #
              </Button>
              <Button
                aria-label={t("attachmentKind.text_note")}
                disabled={pending}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => addAttachment("text_note")}
              >
                +
              </Button>
              <SelectField
                aria-label={t("reasoningEffort")}
                disabled={pending}
                options={(options?.reasoningEfforts ?? []).map((effort) => ({
                  value: effort.id,
                  label: effort.label,
                }))}
                size="sm"
                value={reasoningEffort}
                onChange={(nextValue) =>
                  setReasoningEffort(nextValue as ReasoningEffort)
                }
              />
              <Button
                isIconOnly
                aria-label={t("launch")}
                disabled={!canSubmit}
                size="sm"
                type="submit"
                variant="primary"
              >
                <ArrowUpIcon />
              </Button>
            </div>
          </div>
        </div>

        <div
          className={clsx(
            commandBand,
            "flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3",
          )}
        >
          {hasSelectablePlacement ? (
            <div className="flex items-center gap-1.5">
              <MachineIcon />
              <SelectField
                aria-label={t("machine")}
                disabled={pending}
                options={machineSelectOptions}
                size="sm"
                testId="scratch-machine-selector"
                value={placementSelection}
                onChange={(selection) => {
                  if (selection === placementSelection) return;
                  setOptionsState("loading");
                  setError(null);
                  setPlacementSelection(selection);
                }}
              />
            </div>
          ) : (
            <span className={contextPill}>
              <MachineIcon />
              <span>{readOnlyMachineLabel}</span>
            </span>
          )}
          <div className="flex items-center gap-1.5">
            <ProjectIcon />
            <SelectField
              aria-label={t("project")}
              disabled={projectConversation || pending}
              options={(options?.projects ?? []).map((project) => ({
                value: project.id,
                label: project.name,
              }))}
              size="sm"
              value={projectId}
              onChange={setProjectId}
            />
          </div>
          <div className="flex items-center gap-1.5">
            <BranchIcon />
            <SelectField
              aria-label={t("baseBranch")}
              disabled={!optionsReady || pending}
              options={(optionsReady ? options.branches : []).map((branch) => ({
                value: branch,
                label: branch,
              }))}
              size="sm"
              value={
                optionsReady && options.branches.includes(baseBranch)
                  ? baseBranch
                  : ""
              }
              onChange={setBaseBranch}
            />
            {optionsReady && options.branchesUnavailable ? (
              <span
                className="inline-flex items-center gap-1.5 rounded-md border border-attention/40 bg-attention-soft px-2 py-0.5 text-[11.5px] text-ink"
                role="status"
              >
                <span>{t("branchesUnavailable")}</span>
                <Button
                  disabled={pending}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    if (pending) return;
                    setOptionsState("loading");
                    setReloadOptions((value) => value + 1);
                  }}
                >
                  {common("retry")}
                </Button>
              </span>
            ) : null}
          </div>
          <span className={contextPill} title={t("capabilities")}>
            <CapabilityIcon />
            <span className="min-w-0 truncate">{t("capabilities")}</span>
            <span className="rounded-full bg-ivory px-1.5 py-0.5 font-mono text-[11px] text-mute">
              {capabilityCount}
            </span>
          </span>
          {contextCount > 0 ? (
            <span className={contextPill}>
              <PaperclipIcon />
              <span>{contextCount}</span>
            </span>
          ) : null}
        </div>
      </section>

      <details className="rounded-lg border border-line bg-[color-mix(in_oklab,var(--ivory)_55%,var(--paper))]">
        <summary className={summaryButton}>
          <span>{t("capabilities")}</span>
          <span className="rounded-full bg-paper px-2 py-0.5 text-[10px] text-mute">
            {capabilityCount} · {t("capabilitiesHint")}
          </span>
        </summary>
        <div className="grid gap-2 border-t border-line-soft p-3 md:grid-cols-2 xl:grid-cols-5">
          <details className="rounded-lg border border-line bg-paper">
            <summary className={summaryButton}>
              <span>{t("mcps")}</span>
              <span className="rounded-full bg-ivory px-2 py-0.5 text-[10px] text-mute">
                {mcpIds.length}/{options?.capabilities.mcps.length ?? 0}
              </span>
            </summary>
            <div className="border-t border-line-soft p-1.5">
              <McpSelect
                labels={{
                  empty: t("mcpNoneSelected"),
                  sourceLabels: {
                    platform: t("mcpSourcePlatform"),
                    project: t("mcpSourceProject"),
                    package: t("mcpSourcePackage"),
                    "flow-package": t("mcpSourcePackage"),
                    custom: t("mcpSourceCustom"),
                  },
                }}
                options={(options?.capabilities.mcps ?? []).map((option) => ({
                  value: option.id,
                  label: option.label,
                  source: option.source,
                  detail: option.enforceability,
                }))}
                readOnly={pending}
                testid="scratch-mcps"
                values={mcpIds}
                onChange={setMcpIds}
              />
            </div>
          </details>
          <CapabilityGroup
            readOnly
            label={t("skills")}
            note={t("skillsAllIncluded")}
            options={options?.capabilities.skills ?? []}
          />
          <CapabilityGroup
            disabled={pending}
            label={t("rules")}
            options={options?.capabilities.rules ?? []}
            selectedIds={ruleIds}
            onToggle={(id) => setRuleIds((current) => toggleId(current, id))}
          />
          <CapabilityGroup
            disabled={pending}
            label={t("agentPacks")}
            options={options?.capabilities.agentDefinitions ?? []}
            selectedIds={agentDefinitionIds}
            onToggle={(id) =>
              setAgentDefinitionIds((current) => toggleId(current, id))
            }
          />
          <CapabilityGroup
            disabled={pending}
            label={t("restrictions")}
            options={options?.capabilities.restrictions ?? []}
            selectedIds={restrictionIds}
            onToggle={(id) =>
              setRestrictionIds((current) => toggleId(current, id))
            }
          />
        </div>
      </details>

      {optionsState === "loading" ? (
        <p className="text-sm text-mute" role="status">
          {t("loadingOptions")}
        </p>
      ) : optionsState === "failed" || (optionsReady && !runnerId) ? (
        <div
          className="flex items-center gap-2 text-sm text-ink-2"
          role={optionsState === "failed" ? "alert" : "status"}
        >
          <span>
            {optionsState === "failed"
              ? t("optionsUnavailable")
              : t("chooseReadyRunner")}
          </span>
          <Button
            disabled={pending}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => {
              setError(null);
              setOptionsState("loading");
              setReloadOptions((current) => current + 1);
            }}
          >
            {t("retryOptions")}
          </Button>
        </div>
      ) : null}

      {launchStage ? (
        <div
          aria-live="polite"
          className="flex items-center justify-between gap-3 rounded-lg border border-line bg-paper px-3 py-2 font-mono text-[12px] text-ink-2"
          role="status"
        >
          <span>
            {
              {
                precondition: t("launchStage.precondition"),
                worktree_created: t("launchStage.worktree_created"),
                materializing: t("launchStage.materializing"),
                spawning: t("launchStage.spawning"),
                session_ready: t("launchStage.session_ready"),
                workspace_preparing: t("launchStage.workspace_preparing"),
              }[launchStage]
            }
          </span>
          {!acceptedRun ? (
            launchStage === "precondition" ||
            launchStage === "worktree_created" ||
            launchStage === "materializing" ? (
              <Button
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => launchAbortRef.current?.abort()}
              >
                {t("cancel")}
              </Button>
            ) : launchStage !== "session_ready" ? (
              <span className="text-[11px] text-mute">
                {t("launchStage.committing")}
              </span>
            ) : null
          ) : null}
        </div>
      ) : null}

      {acceptedRun ? (
        <div
          aria-live="polite"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-line bg-amber-soft px-3 py-2 text-[12px] text-ink"
          data-testid="scratch-accepted-run-receipt"
          role="status"
        >
          <span>
            {launchStage
              ? t("launchAcceptedActive")
              : t("launchAcceptedDisconnected")}
          </span>
          <div className="flex items-center gap-2">
            <Button
              disabled={stoppingAccepted}
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => openRun(acceptedRun)}
            >
              {t("openRun")}
            </Button>
            <Button
              disabled={stoppingAccepted || launchStage === "spawning"}
              size="sm"
              title={
                launchStage === "spawning"
                  ? t("stopDisabledSpawning")
                  : undefined
              }
              type="button"
              variant="danger-soft"
              onClick={() => void stopAcceptedLaunch()}
            >
              {stoppingAccepted ? t("stopping") : t("stop")}
            </Button>
            {!launchStage ? (
              <Button
                disabled={stoppingAccepted}
                size="sm"
                type="button"
                variant="ghost"
                onClick={() => setAcceptedRun(null)}
              >
                {t("dismiss")}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {error ? (
        <div
          className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          role="alert"
        >
          {error}
        </div>
      ) : null}
    </form>
  );
}
