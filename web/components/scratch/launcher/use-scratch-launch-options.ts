"use client";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ApiErrorBody } from "@/lib/api-error";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type {
  LaunchOptions,
  ReasoningEffort,
  WorkMode,
} from "@/components/scratch/launcher/scratch-launcher-types";

import { useEffect, useMemo, useRef, useState } from "react";

import {
  deriveMachineSelectOptions,
  deriveReadOnlyMachineLabel,
  selectedCount,
  selectedDefaults,
} from "@/components/scratch/launcher/scratch-launcher-types";
import { readApiErrorBody } from "@/lib/api-error";
import { useLatestRef } from "@/lib/use-latest-ref";

export function useScratchLaunchOptions({
  requestedProjectId,
  formatLauncherError,
  machinePinResetMessage,
  machineLabels,
  setError,
}: {
  requestedProjectId: string;
  formatLauncherError: (body: ApiErrorBody) => string;
  machinePinResetMessage: string;
  machineLabels: {
    machineAuto: string;
    machineInherited: (label: string) => string;
    machineInheritedDefault: string;
    loadingMachine: string;
    machineAutoShort: string;
    localMachine: string;
  };
  setError: (next: string | null) => void;
}) {
  const [options, setOptions] = useState<LaunchOptions | null>(null);
  const [optionsState, setOptionsState] = useState<
    "loading" | "ready" | "failed"
  >("loading");
  const [reloadOptions, setReloadOptions] = useState(0);
  const [projectId, setProjectId] = useState(requestedProjectId);
  const [placementSelection, setPlacementSelection] =
    useState<string>("inherit");
  const [baseBranch, setBaseBranch] = useState("");
  const [branchName, setBranchName] = useState("");
  const [runnerId, setRunnerId] = useState("");
  const [workMode, setWorkMode] = useState<WorkMode>("auto");
  const [reasoningEffort, setReasoningEffort] =
    useState<ReasoningEffort>("high");
  const [mcpIds, setMcpIds] = useState<string[]>([]);
  const [ruleIds, setRuleIds] = useState<string[]>([]);
  const [agentDefinitionIds, setAgentDefinitionIds] = useState<string[]>([]);
  const [restrictionIds, setRestrictionIds] = useState<string[]>([]);

  const lastLoadedProjectIdRef = useRef<string | null>(null);
  const skipNextFetchKeyRef = useRef<string | null>(null);
  const formatLauncherErrorRef = useLatestRef(formatLauncherError);
  const machinePinResetRef = useLatestRef(machinePinResetMessage);
  const setErrorRef = useLatestRef(setError);

  const [adoptedProjectId, setAdoptedProjectId] = useState(requestedProjectId);

  if (adoptedProjectId !== requestedProjectId) {
    setAdoptedProjectId(requestedProjectId);
    setProjectId(requestedProjectId);
  }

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
          setErrorRef.current(machinePinResetRef.current);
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
        setErrorRef.current(err instanceof Error && err.message ? err.message : null);
      });

    return () => controller.abort();
  }, [
    projectId,
    placementSelection,
    reloadOptions,
    formatLauncherErrorRef,
    machinePinResetRef,
    setErrorRef,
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

  // Count everything that materializes into the run: the user-selectable
  // capabilities plus every project skill (scratch always materializes all of
  // them, broad, FR-C3).
  const capabilityCount =
    selectedCount(mcpIds, ruleIds, agentDefinitionIds, restrictionIds) +
    (options?.capabilities.skills.length ?? 0);

  const placement =
    options?.selectedProjectId === projectId ? options.placement : undefined;
  const hasSelectablePlacement = Boolean(
    placement &&
    (placement.choices.length > 0 || placement.autoPlacementEnabled),
  );
  const machineSelectOptions = useMemo(
    () =>
      deriveMachineSelectOptions(placement, {
        machineAuto: machineLabels.machineAuto,
        machineInherited: machineLabels.machineInherited,
        machineInheritedDefault: machineLabels.machineInheritedDefault,
      }),
    [
      placement,
      machineLabels.machineAuto,
      machineLabels.machineInherited,
      machineLabels.machineInheritedDefault,
    ],
  );
  const matchesProject = (options?.selectedProjectId ?? "") === projectId;
  const currentMachine = matchesProject ? (options?.machine ?? null) : null;
  const readOnlyMachineLabel = deriveReadOnlyMachineLabel(
    currentMachine,
    optionsState,
    {
      loadingMachine: machineLabels.loadingMachine,
      machineAutoShort: machineLabels.machineAutoShort,
      localMachine: machineLabels.localMachine,
    },
  );

  return {
    options,
    optionsState,
    setOptionsState,
    triggerReload: () => setReloadOptions((current) => current + 1),
    projectId,
    setProjectId,
    placementSelection,
    setPlacementSelection,
    baseBranch,
    setBaseBranch,
    branchName,
    setBranchName,
    runnerId,
    setRunnerId,
    workMode,
    setWorkMode,
    reasoningEffort,
    setReasoningEffort,
    mcpIds,
    setMcpIds,
    ruleIds,
    setRuleIds,
    agentDefinitionIds,
    setAgentDefinitionIds,
    restrictionIds,
    setRestrictionIds,
    optionsReady,
    selectedProject,
    selectedRunner,
    composerAgent,
    capabilityCatalog,
    capabilityCount,
    hasSelectablePlacement,
    machineSelectOptions,
    readOnlyMachineLabel,
  };
}
