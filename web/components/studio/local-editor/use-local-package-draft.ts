"use client";

import type { AssistantRunnersResponse } from "@/components/studio/local-editor/local-editor-types";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { AuthoredFlowPackageFile } from "@/lib/catalog/authored-types";
import type {
  AssistantRunnerSource,
  CapabilityOption,
  ReferenceSourceGroup,
} from "@/lib/flows/editor/reference-sources";
import type { PlatformMcpCatalogEntry } from "@/lib/queries/platform-mcp-catalog";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { buildPackageCapabilityCatalog } from "@/lib/capabilities/package-catalog";
import { validatePackageArtifactContent } from "@/lib/flows/artifact-validate";
import {
  packageFilesToSubmitValue,
  upsertPackageFile,
} from "@/lib/flows/editor/package-files-draft";
import {
  buildAgentGroupFromFiles,
  buildMcpOptions,
  buildRunnerGroup,
} from "@/lib/flows/editor/reference-sources";
import { useLatestRef } from "@/lib/use-latest-ref";

export function useLocalPackageDraft({
  packageId,
  projectName,
  initialYaml,
  files,
  mcpCatalog,
  runnersGroupLabel,
  agentsGroupLabel,
}: {
  packageId: string;
  projectName: string;
  initialYaml: string;
  files: AuthoredFlowPackageFile[];
  mcpCatalog: PlatformMcpCatalogEntry[];
  runnersGroupLabel: string;
  agentsGroupLabel: string;
}) {
  const [diffRefresh, setDiffRefresh] = useState(0);
  const [flowEditorDirty, setFlowEditorDirty] = useState(false);
  const [packageFilesDirty, setPackageFilesDirty] = useState(false);
  const [draftFiles, setDraftFiles] = useState(files);
  const [changedCount, setChangedCount] = useState<number | null>(null);
  const [runnerSources, setRunnerSources] = useState<AssistantRunnerSource[]>(
    [],
  );

  const originalRef = useLatestRef(files);
  const flowYamlRef = useRef(initialYaml);

  const bumpDiffRefresh = useCallback((): void => {
    setDiffRefresh((n) => n + 1);
  }, []);

  // Track the working-tree changed-count for the Commit-state badge.
  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const res = await fetch(`/api/studio/local-packages/${packageId}/diff`);

        if (!res.ok || cancelled) return;

        const data = (await res.json()) as { changedCount: number };

        if (!cancelled) setChangedCount(data.changedCount);
      } catch {
        // ignore — the badge stays unset
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [packageId, diffRefresh]);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      try {
        const res = await fetch(
          `/api/studio/local-packages/${packageId}/assistant/runners`,
        );

        if (cancelled) return;

        if (!res.ok) {
          setRunnerSources([]);

          return;
        }

        const data = (await res.json()) as AssistantRunnersResponse;

        if (!cancelled) setRunnerSources(data.runners);
      } catch {
        if (!cancelled) setRunnerSources([]);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [packageId]);

  // A fresh server file set (or a save clearing the dirty flag) re-seeds the
  // draft unless there are unsaved package-file edits.
  const [draftSource, setDraftSource] = useState({ files, packageFilesDirty });

  if (
    draftSource.files !== files ||
    draftSource.packageFilesDirty !== packageFilesDirty
  ) {
    setDraftSource({ files, packageFilesDirty });
    if (!packageFilesDirty) setDraftFiles(files);
  }

  const handleYamlChange = useCallback((value: string): void => {
    flowYamlRef.current = value;
  }, []);

  const handleDraftFilesChange = useCallback(
    (next: AuthoredFlowPackageFile[]): void => {
      setDraftFiles(next);
      setPackageFilesDirty(
        packageFilesToSubmitValue(next) !==
          packageFilesToSubmitValue(originalRef.current),
      );
    },
    [originalRef],
  );

  // Warn before a browser-level navigation while the draft has unsaved edits.
  useEffect(() => {
    if (!packageFilesDirty && !flowEditorDirty) return;

    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };

    window.addEventListener("beforeunload", onBeforeUnload);

    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [packageFilesDirty, flowEditorDirty]);

  const hasBlockingArtifactIssues = useMemo(
    () =>
      validatePackageArtifactContent(draftFiles).some(
        (issue) => issue.severity === "block",
      ),
    [draftFiles],
  );

  const schemaFiles = useMemo(
    () =>
      draftFiles
        .filter(
          (file) =>
            file.path.startsWith("schemas/") && file.path.endsWith(".json"),
        )
        .map((file) => ({ path: file.path, content: file.content })),
    [draftFiles],
  );

  const handleWriteSchemaFile = useCallback(
    (path: string, content: string): void => {
      handleDraftFilesChange(upsertPackageFile(draftFiles, path, content));
    },
    [draftFiles, handleDraftFilesChange],
  );

  const participantSources = useMemo<ReferenceSourceGroup[]>(() => {
    const runnerGroup = {
      ...buildRunnerGroup(runnerSources),
      label: runnersGroupLabel,
    };
    const agentGroup = {
      ...buildAgentGroupFromFiles(projectName, draftFiles),
      label: agentsGroupLabel,
    };

    return [runnerGroup, agentGroup];
  }, [
    agentsGroupLabel,
    draftFiles,
    projectName,
    runnerSources,
    runnersGroupLabel,
  ]);

  const promptAdapter = useMemo<AdapterId>(
    () =>
      (runnerSources.find((runner) => runner.isDefault)?.adapter ??
        runnerSources[0]?.adapter ??
        "claude") as AdapterId,
    [runnerSources],
  );

  const promptCatalog = useMemo(
    () => buildPackageCapabilityCatalog(draftFiles, promptAdapter),
    [draftFiles, promptAdapter],
  );

  const mcpOptions = useMemo<CapabilityOption[]>(
    () => buildMcpOptions(mcpCatalog),
    [mcpCatalog],
  );

  return {
    originalRef,
    flowYamlRef,
    diffRefresh,
    bumpDiffRefresh,
    flowEditorDirty,
    setFlowEditorDirty,
    packageFilesDirty,
    setPackageFilesDirty,
    draftFiles,
    setDraftFiles,
    changedCount,
    setChangedCount,
    hasBlockingArtifactIssues,
    schemaFiles,
    participantSources,
    promptAdapter,
    promptCatalog,
    mcpOptions,
    handleYamlChange,
    handleDraftFilesChange,
    handleWriteSchemaFile,
  };
}
