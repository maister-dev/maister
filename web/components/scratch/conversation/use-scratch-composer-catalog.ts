"use client";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type { RunningLiveCommand } from "@/lib/capabilities/running-catalog";
import type { ScratchDetail } from "@/lib/scratch-runs/dialog";

import { useTranslations } from "next-intl";
import { useEffect, useMemo, useState } from "react";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { buildRunningCommandCatalog } from "@/lib/capabilities/running-catalog";
import { useLatestRef } from "@/lib/use-latest-ref";

export function useScratchComposerCatalog({
  runId,
  detail,
  onError,
}: {
  runId: string;
  detail: ScratchDetail | null;
  onError: (message: string) => void;
}) {
  const t = useTranslations("scratch");
  const tRef = useLatestRef(t);
  const onErrorRef = useLatestRef(onError);
  const [projectCatalogState, setProjectCatalogState] = useState<{
    key: string;
    capabilities: ProjectCapabilityCatalogEntry[];
  }>({ key: "", capabilities: [] });
  const [liveCommandsState, setLiveCommandsState] = useState<{
    runId: string;
    commands: RunningLiveCommand[];
  }>({ runId: "", commands: [] });

  const composerAgent: AdapterId = useMemo(() => {
    const rawAgent =
      detail?.run.capabilityAgent ??
      detail?.run.runnerSnapshot?.capabilityAgent ??
      "claude";

    return getAdapterSupportById(rawAgent)?.id ?? "claude";
  }, [
    detail?.run.capabilityAgent,
    detail?.run.runnerSnapshot?.capabilityAgent,
  ]);
  const projectSlug = detail?.run.projectSlug ?? null;
  const detailDialogStatus = detail?.scratch.dialogStatus ?? null;
  const catalogKey = projectSlug ? `${projectSlug}:${composerAgent}` : "";

  useEffect(() => {
    if (!projectSlug) return;

    const encodedProjectSlug = encodeURIComponent(projectSlug);
    const controller = new AbortController();

    async function loadProjectCapabilities(): Promise<void> {
      const catalogResponse = await fetch(
        `/api/projects/${encodedProjectSlug}/capability-catalog?agent=${encodeURIComponent(composerAgent)}`,
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      const catalogPayload = catalogResponse.ok
        ? ((await catalogResponse.json()) as {
            capabilities?: ProjectCapabilityCatalogEntry[];
          })
        : { capabilities: [] };

      if (controller.signal.aborted) return;
      setProjectCatalogState({
        key: `${projectSlug}:${composerAgent}`,
        capabilities: catalogPayload.capabilities ?? [],
      });
    }

    void loadProjectCapabilities().catch(() => {
      if (controller.signal.aborted) return;
      setProjectCatalogState({
        key: `${projectSlug}:${composerAgent}`,
        capabilities: [],
      });
      onErrorRef.current(tRef.current("errorGeneric"));
    });

    return () => controller.abort();
  }, [projectSlug, composerAgent, onErrorRef, tRef]);

  useEffect(() => {
    if (!projectSlug) return;

    const controller = new AbortController();

    async function loadLiveCommands(): Promise<void> {
      const commandsResponse = await fetch(
        `/api/scratch-runs/${runId}/commands`,
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      const commandsPayload = commandsResponse.ok
        ? ((await commandsResponse.json()) as {
            commands?: RunningLiveCommand[];
          })
        : { commands: [] };

      if (controller.signal.aborted) return;
      setLiveCommandsState({
        runId,
        commands: commandsPayload.commands ?? [],
      });
    }

    void loadLiveCommands().catch(() => {
      if (controller.signal.aborted) return;
      setLiveCommandsState({ runId, commands: [] });
      onErrorRef.current(tRef.current("errorGeneric"));
    });

    return () => controller.abort();
  }, [projectSlug, runId, detailDialogStatus, onErrorRef, tRef]);

  const commandCatalog = useMemo(() => {
    if (!projectSlug) return [];
    const capabilities =
      projectCatalogState.key === catalogKey
        ? projectCatalogState.capabilities
        : [];
    const commands =
      liveCommandsState.runId === runId ? liveCommandsState.commands : [];

    return buildRunningCommandCatalog(commands, capabilities, composerAgent);
  }, [
    catalogKey,
    composerAgent,
    liveCommandsState,
    projectCatalogState,
    projectSlug,
    runId,
  ]);

  return { composerAgent, commandCatalog };
}
