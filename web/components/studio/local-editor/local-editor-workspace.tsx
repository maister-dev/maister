"use client";

import type { PackageFilesEditorLabels } from "@/components/flows/package-files-editor";
import type { LocalPackageEditorLabels } from "@/components/studio/local-editor/local-editor-types";
import type { DivergenceCutOption } from "@/components/studio/upstream-divergence-drawer";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type {
  AuthoredFlowPackageFile,
  AuthoredFlowPackageFileKind,
} from "@/lib/catalog/authored-types";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type {
  CapabilityOption,
  ReferenceSourceGroup,
} from "@/lib/flows/editor/reference-sources";
import type { FlowLayout } from "@/lib/flows/graph/presentation-layout";
import type { GraphTopology } from "@/lib/queries/flow-graph-view";
import type { PackageBom } from "@/lib/queries/package-bom";
import type { PlatformMcpCatalogEntry } from "@/lib/queries/platform-mcp-catalog";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { FlowEditorTabs } from "@/components/flows/flow-editor-tabs";
import { PackageFilesEditor } from "@/components/flows/package-files-editor";
import { buildImportDialogLabels } from "@/components/studio/import-dialog";
import { LocalPackageDiffDrawer } from "@/components/studio/local-package-diff-drawer";
import {
  applyRename,
  PackageComposition,
  renameLabels,
} from "@/components/studio/package-composition";
import { PackageFileNavigator } from "@/components/studio/package-file-navigator";
import { SkillScreen } from "@/components/studio/skill-screen";

export function LocalEditorWorkspace({
  packageId,
  sessionId,
  initialTitle,
  identity,
  flowPath,
  skillId,
  initialYaml,
  initialManifest,
  topology,
  layout,
  diff,
  canvasAvailable,
  blockingValidationMessage,
  bom,
  labels,
  filesLabels,
  fileKindLabels,
  mcpCatalog,
  divergence,
  readOnly,
  draftFiles,
  packageFilesDirty,
  diffRefresh,
  inspectorEl,
  mcpOptions,
  participantSources,
  promptAdapter,
  promptCatalog,
  schemaFiles,
  onChangedCount,
  onDraftFilesChange,
  onSaveDraft,
  onCreateArtifact,
  onCreateFlow,
  onCompareElement,
  onCatalogApplied,
  onSaveAction,
  onFlowDirtyChange,
  onSelectNode,
  onWriteSchemaFile,
  onYamlChange,
}: {
  packageId: string;
  sessionId: string;
  initialTitle: string;
  identity: { project: string; slug: string; kind: string };
  flowPath: string | null;
  skillId: string | null;
  initialYaml: string;
  initialManifest: FlowYamlV1 | null;
  topology: GraphTopology | null;
  layout: FlowLayout | null;
  diff: string;
  canvasAvailable: boolean;
  blockingValidationMessage: string | null;
  bom: PackageBom;
  labels: LocalPackageEditorLabels;
  filesLabels: PackageFilesEditorLabels;
  fileKindLabels: Record<AuthoredFlowPackageFileKind, string>;
  mcpCatalog: PlatformMcpCatalogEntry[];
  divergence: { cuts: DivergenceCutOption[] } | null;
  readOnly: boolean;
  draftFiles: AuthoredFlowPackageFile[];
  packageFilesDirty: boolean;
  diffRefresh: number;
  inspectorEl: HTMLDivElement | null;
  mcpOptions: CapabilityOption[];
  participantSources: ReferenceSourceGroup[];
  promptAdapter: AdapterId;
  promptCatalog: ProjectCapabilityCatalogEntry[];
  schemaFiles: Array<{ path: string; content: string }>;
  onChangedCount: (count: number) => void;
  onDraftFilesChange: (next: AuthoredFlowPackageFile[]) => void;
  onSaveDraft: () => void;
  onCreateArtifact: (next: AuthoredFlowPackageFile[], navigate: string) => void;
  onCreateFlow: () => void;
  onCompareElement: (path: string) => void;
  onCatalogApplied: () => void;
  onSaveAction: (formData: FormData) => Promise<void>;
  onFlowDirtyChange: (dirty: boolean) => void;
  onSelectNode: (nodeId: string | null) => void;
  onWriteSchemaFile: (path: string, content: string) => void;
  onYamlChange: (value: string) => void;
}): ReactElement {
  const tStudio = useTranslations("studio");

  const navigatorLabels = {
    viewFinder: tStudio("composition.files.viewFinder"),
    viewTree: tStudio("composition.files.viewTree"),
    newFile: tStudio("composition.files.newFile"),
    newFolder: tStudio("composition.files.newFolder"),
    newFolderName: tStudio("composition.files.newFolderName"),
    upload: tStudio("composition.files.upload"),
    root: tStudio("composition.files.root"),
    save: tStudio("composition.files.save"),
    empty: tStudio("composition.files.empty"),
    selectHint: tStudio("composition.files.selectHint"),
    rename: tStudio("composition.files.rename"),
    remove: tStudio("composition.files.remove"),
    confirmDelete: tStudio("composition.files.confirmDelete"),
    confirm: tStudio("composition.files.confirm"),
    cancel: tStudio("composition.files.cancel"),
    errorConflict: tStudio("composition.files.errorConflict"),
    errorPrecondition: tStudio("composition.files.errorPrecondition"),
    errorConfiguration: tStudio("composition.files.errorConfiguration"),
  };

  if (flowPath === null) {
    if (skillId !== null) {
      return (
        <SkillScreen
          dirty={packageFilesDirty}
          draftFiles={draftFiles}
          filesLabels={filesLabels}
          importLabels={buildImportDialogLabels(tStudio)}
          labels={{
            crumbStudio: labels.crumbStudio,
            crumbLocal: labels.crumbLocal,
            crumbSkills: tStudio("viewer.tabSkills"),
            root: tStudio("catalog.root"),
            registerLegacy: tStudio("catalog.registerLegacy"),
            migrationError: tStudio("catalog.legacyRegistrationError"),
            notFound: tStudio("composition.notFound"),
            rename: renameLabels(tStudio),
          }}
          mcpCatalog={mcpCatalog}
          name={identity.project}
          navigatorLabels={navigatorLabels}
          packageId={packageId}
          readOnly={readOnly}
          sessionId={sessionId}
          skillId={skillId}
          onDraftFilesChange={onDraftFilesChange}
          onRename={(newName) =>
            applyRename(
              {
                kind: "skills",
                id: skillId,
                path: `skills/${skillId}`,
                newName,
                packageId,
                draftFiles,
              },
              tStudio,
              onCreateArtifact,
            )
          }
          onSave={onSaveDraft}
        />
      );
    }

    return (
      <PackageComposition
        bom={bom}
        dirty={packageFilesDirty}
        draftFiles={draftFiles}
        fileCount={draftFiles.length}
        filesEditor={
          <PackageFileNavigator
            dirty={packageFilesDirty}
            draftFiles={draftFiles}
            filesLabels={filesLabels}
            importLabels={buildImportDialogLabels(tStudio)}
            labels={navigatorLabels}
            mcpCatalog={mcpCatalog}
            packageId={packageId}
            readOnly={readOnly}
            sessionId={sessionId}
            onDraftFilesChange={onDraftFilesChange}
            onSaveDraft={onSaveDraft}
          />
        }
        filesLabels={filesLabels}
        mcpCatalog={mcpCatalog}
        name={identity.project}
        packageId={packageId}
        readOnly={readOnly}
        saveLabel={labels.home.save}
        sessionId={sessionId}
        onCatalogApplied={onCatalogApplied}
        onCompareElement={divergence ? onCompareElement : undefined}
        onCreateArtifact={onCreateArtifact}
        onCreateFlow={onCreateFlow}
        onDraftFilesChange={onDraftFilesChange}
        onSaveDraft={onSaveDraft}
      />
    );
  }

  return (
    <FlowEditorTabs
      key={flowPath}
      canManage={!readOnly}
      canvasAvailable={canvasAvailable}
      capId={identity.slug}
      diff={diff}
      diffDrawer={
        <LocalPackageDiffDrawer
          canManage={!readOnly && blockingValidationMessage === null}
          diffViewLabels={labels.diffView}
          labels={labels.diff}
          packageId={packageId}
          refreshSignal={diffRefresh}
          sessionId={sessionId}
          onChanged={onChangedCount}
        />
      }
      draftVersion={0}
      filesDrawer={
        <PackageFilesEditor
          disabled={readOnly}
          files={draftFiles}
          kindLabels={fileKindLabels}
          labels={filesLabels}
          mcpCatalog={mcpCatalog}
          onFilesChange={onDraftFilesChange}
        />
      }
      hasDraft={false}
      identity={identity}
      initialManifest={canvasAvailable ? initialManifest : null}
      initialTitle={initialTitle}
      initialYaml={initialYaml}
      inspectorContainer={inspectorEl}
      labels={labels.editor}
      layout={layout}
      lifecycleLabel={identity.kind}
      mcpOptions={mcpOptions}
      participantSources={participantSources}
      projectSlug={identity.slug}
      promptAdapter={promptAdapter}
      promptCatalog={promptCatalog}
      publishAction={onSaveAction}
      readinessReady={false}
      saveAction={onSaveAction}
      schemaFiles={schemaFiles}
      topology={topology}
      onDirtyChange={onFlowDirtyChange}
      onSelectNode={onSelectNode}
      onWriteSchemaFile={onWriteSchemaFile}
      onYamlChange={onYamlChange}
    />
  );
}
