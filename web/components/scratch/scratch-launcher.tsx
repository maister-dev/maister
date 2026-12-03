"use client";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type { LaunchStage } from "@/lib/runs/launch-progress";
import type { ReactElement } from "react";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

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
import { McpSelect } from "@/components/mcp/mcp-select";
import { readApiError } from "@/lib/api-error";
import { readLaunchStream } from "@/lib/runs/launch-progress";
import { errorText } from "@/lib/scratch-runs/dialog";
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

type LaunchOptions = {
  machine: {
    id: string;
    label: string;
    readOnly: true;
  };
  projects: ProjectOption[];
  selectedProjectId: string | null;
  defaultBaseBranch?: string;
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
  onLaunched?: (response: ScratchLaunchResponse) => void;
  // embedded: rendered inside the launch modal, which already supplies the
  // panel chrome — drop the launcher's own shell/border so it reads as one
  // panel, not a panel nested in a panel.
  embedded?: boolean;
};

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

function iconLabel(label: string): string {
  return label.trim().length > 0 ? label : "untitled";
}

function bytesSummary(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kib = bytes / 1024;

  if (kib < 1024) return `${kib.toFixed(kib >= 10 ? 0 : 1)} KB`;

  const mib = kib / 1024;

  return `${mib.toFixed(mib >= 10 ? 0 : 1)} MB`;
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
  return (
    <span
      aria-hidden="true"
      className={clsx(
        "inline-flex h-5 w-5 items-center justify-center rounded-full font-mono text-[11px] font-semibold",
        agent === "claude"
          ? "bg-[#f27f4c]/15 text-[#f27f4c]"
          : "bg-amber-soft text-amber",
      )}
    >
      {agent === "claude" ? "*" : "C"}
    </span>
  );
}

function CapabilityGroup({
  label,
  options,
  selectedIds,
  onToggle,
  readOnly,
  note,
}: {
  label: string;
  options: CapabilityOption[];
  selectedIds?: string[];
  onToggle?: (id: string) => void;
  // readOnly: the selection is not user-controlled (scratch skills are always
  // broad, FR-C3) — every option is shown as included and cannot be toggled.
  readOnly?: boolean;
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
            disabled={readOnly}
            isSelected={readOnly || (selectedIds?.includes(option.id) ?? false)}
            onChange={() => onToggle?.(option.id)}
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
  onLaunched,
  embedded = false,
}: ScratchLauncherProps = {}): ReactElement {
  const t = useTranslations("scratch");
  const tApiErrors = useTranslations("apiErrors");
  const workspace = useTranslations("productWorkspace");
  const router = useRouter();
  const searchParams = useSearchParams();
  const routeProjectId = searchParams.get("projectId");
  const requestedProjectId = initialProjectId ?? routeProjectId ?? "";

  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [selectedVisibility, setSelectedVisibility] =
    useState<ScratchVisibility>("private");
  const visibility = linkedTaskId ? "project" : selectedVisibility;
  const visibilityHintId = useId();
  const [error, setError] = useState<string | null>(null);
  const [projectId, setProjectId] = useState(requestedProjectId);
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
  const [{ files, filePreviews }, setFileSelection] = useState<{
    files: File[];
    filePreviews: ReadonlyMap<File, string>;
  }>({ files: [], filePreviews: new Map() });
  const launchIntent = useRef<{
    key: string;
    payload: string;
    files: readonly File[];
  } | null>(null);
  const [mcpIds, setMcpIds] = useState<string[]>([]);
  const [ruleIds, setRuleIds] = useState<string[]>([]);
  const [agentDefinitionIds, setAgentDefinitionIds] = useState<string[]>([]);
  const [restrictionIds, setRestrictionIds] = useState<string[]>([]);
  const [launchStage, setLaunchStage] = useState<LaunchStage | null>(null);
  const launchAbortRef = useRef<AbortController | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // The mount, and every project switch, reloads the launch options.
  const [optionsProjectId, setOptionsProjectId] = useState(projectId);

  if (optionsProjectId !== projectId) {
    setOptionsProjectId(projectId);
    setLoading(true);
    setError(null);
  }

  useEffect(() => {
    const controller = new AbortController();
    const query = projectId
      ? `?projectId=${encodeURIComponent(projectId)}`
      : "";

    fetch(`/api/scratch-runs/launch-options${query}`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            t(errorText(await response.json().catch(() => null))),
          );
        }

        return (await response.json()) as LaunchOptions;
      })
      .then((payload) => {
        setOptions(payload);
        setProjectId(payload.selectedProjectId ?? "");
        setBaseBranch(payload.defaultBaseBranch ?? payload.branches[0] ?? "");
        setBranchName("");
        setRunnerId(payload.defaultRunnerId ?? payload.runners[0]?.id ?? "");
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
        setRestrictionIds(selectedDefaults(payload.capabilities.restrictions));
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setError(t("errorGeneric"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [projectId]);

  useEffect(
    () => () => {
      for (const url of filePreviews.values()) URL.revokeObjectURL(url);
    },
    [filePreviews],
  );

  function selectFiles(nextFiles: File[]): void {
    const previews = new Map<File, string>();

    for (const file of nextFiles) {
      if (file.type.startsWith("image/"))
        previews.set(file, URL.createObjectURL(file));
    }
    setFileSelection({ files: nextFiles, filePreviews: previews });
  }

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
      .then((payload: { capabilities?: ProjectCapabilityCatalogEntry[] }) =>
        setCapabilityCatalog(payload.capabilities ?? []),
      )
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
    !!projectId &&
    !!baseBranch &&
    !!runnerId &&
    Boolean(selectedRunner?.enabled && selectedRunner.ready) &&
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
    selectFiles(files.filter((_, itemIndex) => itemIndex !== index));
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function handleSubmit(
    event: React.FormEvent<HTMLFormElement>,
  ): Promise<void> {
    event.preventDefault();
    setPending(true);
    setError(null);

    const cleanedAttachments = attachments
      .map((attachment) => ({
        kind: attachment.kind,
        label: attachment.label.trim() || undefined,
        value: attachment.value.trim(),
      }))
      .filter((attachment) => attachment.value.length > 0);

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
      const snapshot = JSON.stringify(input);
      const sameIntent =
        launchIntent.current?.payload === snapshot &&
        launchIntent.current.files === files;

      if (projectConversation && !sameIntent) {
        launchIntent.current = {
          key: crypto.randomUUID(),
          payload: snapshot,
          files,
        };
      }
      const launchPayload = projectConversation
        ? { ...input, launchKey: launchIntent.current?.key }
        : input;
      const requestInit: RequestInit =
        files.length > 0
          ? (() => {
              const formData = new FormData();

              formData.set("payload", JSON.stringify(launchPayload));
              for (const file of files) formData.append("files", file);

              return { method: "POST", body: formData };
            })()
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(launchPayload),
            };
      const controller = new AbortController();

      launchAbortRef.current = controller;
      setLaunchStage("precondition");

      const response = await fetch("/api/scratch-runs", {
        ...requestInit,
        signal: controller.signal,
      });

      // A pre-stream precondition failure short-circuits to a JSON error with
      // its HTTP status; only the staged launch is `text/event-stream`.
      if (
        !(response.headers.get("content-type") ?? "").includes(
          "text/event-stream",
        )
      ) {
        setError(await readApiError(response, tApiErrors));

        return;
      }

      let openedRun = false;
      const openRun = (result: ScratchLaunchResponse): void => {
        if (openedRun) return;
        openedRun = true;

        if (onLaunched) {
          onLaunched(result);
        } else {
          router.push(result.dialogUrl ?? `/scratch-runs/${result.runId}`);
        }
        window.dispatchEvent(new Event(PRODUCT_PROJECT_CONVERSATIONS_CHANGED));
        router.refresh();
      };
      const streamed = await readLaunchStream<ScratchLaunchResponse>(
        response,
        (stage, event) => {
          setLaunchStage(stage);
          if (stage !== "session_ready" || !event.runId) return;

          openRun({
            runId: event.runId,
            dialogUrl: event.dialogUrl ?? `/scratch-runs/${event.runId}`,
          });
        },
      );

      if (streamed.error) {
        setError(t(errorText(streamed.error)));

        return;
      }
      if (!streamed.result) {
        setError(t("launchInterrupted"));

        return;
      }

      openRun(streamed.result);
    } catch {
      // A user cancel (abort) GCs server-side; surface nothing.
      if (!launchAbortRef.current?.signal.aborted) {
        setError(t("errorGeneric"));
      }
    } finally {
      launchAbortRef.current = null;
      setLaunchStage(null);
      setPending(false);
    }
  }

  if (loading && !options) {
    return (
      <div className="rounded-lg border border-line bg-paper px-4 py-5 font-mono text-[12px] text-mute">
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
            placeholder={t("workspaceNamePlaceholder")}
            size="sm"
            value={workspaceName}
            onChange={(nextValue) => setWorkspaceName(nextValue)}
          />
          <TextField
            aria-label={t("branchName")}
            isDisabled={visibility === "private"}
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
          )}
        >
          {files.length > 0 ||
          attachments.length > 0 ||
          linkedIssueUrl.trim() ? (
            <div className="mb-3 flex flex-col gap-2 overflow-y-auto pr-1">
              {files.length > 0 ? (
                <div className="flex gap-2 overflow-x-auto pb-1">
                  {files.map((file, index) => {
                    const preview = filePreviews.get(file) ?? null;

                    return (
                      <div
                        key={`${file.name}-${index}`}
                        className="group relative flex min-w-[160px] max-w-[220px] items-center gap-2 rounded-lg border border-line-soft bg-paper p-2"
                      >
                        {preview ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            alt=""
                            className="h-10 w-10 rounded-md object-cover"
                            src={preview}
                          />
                        ) : (
                          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-ivory font-mono text-[10px] text-mute">
                            FILE
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[12px] font-semibold text-ink">
                            {iconLabel(file.name)}
                          </span>
                          <span className="block font-mono text-[10.5px] text-mute">
                            {bytesSummary(file.size)}
                          </span>
                        </span>
                        <Button
                          isIconOnly
                          aria-label={t("remove")}
                          size="sm"
                          type="button"
                          variant="secondary"
                          onClick={() => removeFile(index)}
                        >
                          x
                        </Button>
                      </div>
                    );
                  })}
                </div>
              ) : null}

              {linkedIssueUrl.trim() ? (
                <div className="grid gap-2 rounded-lg border border-line-soft bg-paper p-2 md:grid-cols-[120px_1fr_auto]">
                  <span className="self-center rounded-full bg-ivory px-2 py-1 font-mono text-[10.5px] font-semibold text-mute">
                    {t("linkedIssue")}
                  </span>
                  <TextField
                    aria-label={t("linkedIssue")}
                    placeholder="https://github.com/org/repo/issues/123"
                    size="sm"
                    type="url"
                    value={linkedIssueUrl}
                    onChange={(nextValue) => setLinkedIssueUrl(nextValue)}
                  />
                  <Button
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
                    placeholder={t("attachmentLabel")}
                    size="sm"
                    value={attachment.label}
                    onChange={(nextValue) =>
                      updateAttachment(index, { label: nextValue })
                    }
                  />
                  <TextField
                    aria-label={t("attachmentValue")}
                    placeholder={t("attachmentValue")}
                    size="sm"
                    value={attachment.value}
                    onChange={(nextValue) =>
                      updateAttachment(index, { value: nextValue })
                    }
                  />
                  <Button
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
            labels={{
              placeholder: t("promptPlaceholder"),
              unsupportedBadge: t("composerUnsupported"),
            }}
            testId="scratch-composer"
            value={prompt}
            onChange={setPrompt}
            onSubmitShortcut={() => {
              if (canSubmit) formRef.current?.requestSubmit();
            }}
          />

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                {selectedRunner ? (
                  <AgentMark agent={selectedRunner.capabilityAgent} />
                ) : null}
                <SelectField
                  aria-label={t("runner")}
                  className="max-w-[260px]"
                  options={(options?.runners ?? []).map((runner) => ({
                    value: runner.id,
                    label: runner.ready
                      ? runner.displayLabel
                      : `${runner.displayLabel} / NotReady`,
                    disabled: !runner.enabled || !runner.ready,
                  }))}
                  size="sm"
                  value={runnerId}
                  onChange={setRunnerId}
                />
              </div>
              <SelectField
                aria-label={t("workMode")}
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
                aria-label={t("files")}
                className="sr-only"
                type="file"
                onChange={(event) =>
                  selectFiles(Array.from(event.currentTarget.files ?? []))
                }
              />
              <Button
                aria-label={t("attachment")}
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => fileInputRef.current?.click()}
              >
                <PaperclipIcon />
              </Button>
              <Button
                aria-label={t("linkedIssue")}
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
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => addAttachment("text_note")}
              >
                +
              </Button>
              <SelectField
                aria-label={t("reasoningEffort")}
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
          <span className={contextPill}>
            <MachineIcon />
            <span>{options?.machine.label ?? t("localMachine")}</span>
          </span>
          <div className="flex items-center gap-1.5">
            <ProjectIcon />
            <SelectField
              aria-label={t("project")}
              disabled={projectConversation}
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

              options={(options?.branches ?? []).map((branch) => ({
                value: branch,
                label: branch,
              }))}
              size="sm"
              value={baseBranch}
              onChange={setBaseBranch}
            />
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
            label={t("rules")}
            options={options?.capabilities.rules ?? []}
            selectedIds={ruleIds}
            onToggle={(id) => setRuleIds((current) => toggleId(current, id))}
          />
          <CapabilityGroup
            label={t("agentPacks")}
            options={options?.capabilities.agentDefinitions ?? []}
            selectedIds={agentDefinitionIds}
            onToggle={(id) =>
              setAgentDefinitionIds((current) => toggleId(current, id))
            }
          />
          <CapabilityGroup
            label={t("restrictions")}
            options={options?.capabilities.restrictions ?? []}
            selectedIds={restrictionIds}
            onToggle={(id) =>
              setRestrictionIds((current) => toggleId(current, id))
            }
          />
        </div>
      </details>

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
              }[launchStage]
            }
          </span>
          <Button
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => launchAbortRef.current?.abort()}
          >
            {t("cancel")}
          </Button>
        </div>
      ) : null}

      {error ? (
        <div className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger">
          {error}
        </div>
      ) : null}
    </form>
  );
}
