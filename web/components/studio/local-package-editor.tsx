"use client";

import type { ScratchHeaderInfo } from "@/components/scratch/scratch-conversation";
import type {
  LocalPackageEditorLabels,
  LocalPackageEditorProps,
  LockSnapshot,
} from "@/components/studio/local-editor/local-editor-types";
import type { ReactElement } from "react";

import { useCallback, useState } from "react";

import { useEditorLock } from "@/components/flows/use-editor-lock";
import { useLibrarianHostComposer } from "@/components/librarian/librarian-provider";
import { LocalEditorAiDrawer } from "@/components/studio/local-editor/local-editor-ai-drawer";
import { LocalEditorDialogs } from "@/components/studio/local-editor/local-editor-dialogs";
import { LocalEditorHeaderAndBanners } from "@/components/studio/local-editor/local-editor-header-and-banners";
import { LocalEditorWorkspace } from "@/components/studio/local-editor/local-editor-workspace";
import { useLocalPackageActions } from "@/components/studio/local-editor/use-local-package-actions";
import { useLocalPackageDraft } from "@/components/studio/local-editor/use-local-package-draft";

export type { LocalPackageEditorLabels, LockSnapshot };

export function LocalPackageEditor({
  packageId,
  canManage,
  initialLock,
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
  files,
  bom,
  labels,
  filesLabels,
  fileKindLabels,
  mcpCatalog,
  divergence,
  sync,
  recoveryStatus = "ready",
}: LocalPackageEditorProps): ReactElement {
  const {
    sessionId,
    heldByMe: lockHeldByMe,
    holderLabel,
    confirmed: lockConfirmedByMe,
    release: releaseEditorLock,
    markLost: markLockLost,
  } = useEditorLock({
    basePath: `/api/studio/local-packages/${packageId}`,
    initialLock,
  });

  const [assistantBusy, setAssistantBusy] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  useLibrarianHostComposer(aiOpen);
  const [aiHeader, setAiHeader] = useState<ScratchHeaderInfo | null>(null);
  const [inspectorEl, setInspectorEl] = useState<HTMLDivElement | null>(null);

  const draft = useLocalPackageDraft({
    packageId,
    projectName: identity.project,
    initialYaml,
    files,
    mcpCatalog,
    runnersGroupLabel: labels.editor.editor.nodeForm.consensus.runnersGroup,
    agentsGroupLabel: labels.editor.editor.nodeForm.consensus.agentsGroup,
  });

  const actions = useLocalPackageActions({
    packageId,
    flowPath,
    initialTitle,
    sessionId,
    draftFiles: draft.draftFiles,
    flowEditorDirty: draft.flowEditorDirty,
    packageFilesDirty: draft.packageFilesDirty,
    originalRef: draft.originalRef,
    flowYamlRef: draft.flowYamlRef,
    setDraftFiles: draft.setDraftFiles,
    setFlowEditorDirty: draft.setFlowEditorDirty,
    setPackageFilesDirty: draft.setPackageFilesDirty,
    bumpDiffRefresh: draft.bumpDiffRefresh,
    releaseEditorLock,
    markLockLost,
  });

  const handleNodeSelected = useCallback((nodeId: string | null): void => {
    if (nodeId !== null) setAiOpen(false);
  }, []);

  const readOnly =
    !canManage || !lockHeldByMe || assistantBusy || recoveryStatus !== "ready";
  const crumbLeaf = flowPath
    ? (initialManifest?.name ?? flowPath.split("/")[1] ?? flowPath)
    : skillId
      ? skillId
      : null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <LocalEditorHeaderAndBanners
        aiOpen={aiOpen}
        assistantBusy={assistantBusy}
        blockingValidationMessage={blockingValidationMessage}
        canManage={canManage}
        changedCount={draft.changedCount}
        crumbLeaf={crumbLeaf}
        divergence={divergence}
        flowPath={flowPath}
        hasBlockingArtifactIssues={draft.hasBlockingArtifactIssues}
        holderLabel={holderLabel}
        initialTitle={initialTitle}
        labels={labels}
        lockHeldByMe={lockHeldByMe}
        packageId={packageId}
        readOnly={readOnly}
        recoveringCreation={actions.recoveringCreation}
        recoveryError={actions.recoveryError}
        recoveryStatus={recoveryStatus}
        sessionId={sessionId}
        status={actions.status}
        sync={sync}
        onEndEdit={actions.endEdit}
        onOpenDivergence={() => {
          actions.setDivergenceElement(null);
          actions.setDivergenceOpen(true);
        }}
        onOpenImport={() => actions.setImporting(true)}
        onOpenPublish={() => actions.setPublishOpen(true)}
        onOpenReview={() => actions.setReviewOpen(true)}
        onRecoverCreation={() => void actions.recoverCreation()}
        onReload={actions.reloadPage}
        onToggleAi={() => setAiOpen((open) => !open)}
      />

      <LocalEditorDialogs
        createFlowBusy={actions.createFlowBusy}
        createFlowError={actions.createFlowError}
        createFlowOpen={actions.createFlowOpen}
        divergence={divergence}
        divergenceElement={actions.divergenceElement}
        divergenceOpen={actions.divergenceOpen}
        importing={actions.importing}
        labels={labels}
        packageId={packageId}
        publishOpen={actions.publishOpen}
        reviewOpen={actions.reviewOpen}
        sessionId={sessionId}
        onCloseCreateFlow={() => {
          actions.setCreateFlowOpen(false);
          actions.setCreateFlowError(null);
        }}
        onCloseDivergence={() => actions.setDivergenceOpen(false)}
        onCloseImport={() => actions.setImporting(false)}
        onClosePublish={() => actions.setPublishOpen(false)}
        onCloseReview={() => actions.setReviewOpen(false)}
        onCommitted={actions.onAssistantActivity}
        onImported={actions.onAssistantActivity}
        onSubmitNewFlow={actions.submitNewFlow}
      />

      <div className="flex min-h-0 flex-1 gap-3">
        <div className="min-h-0 min-w-0 flex-1">
          <LocalEditorWorkspace
            blockingValidationMessage={blockingValidationMessage}
            bom={bom}
            canvasAvailable={canvasAvailable}
            diff={diff}
            diffRefresh={draft.diffRefresh}
            divergence={divergence}
            draftFiles={draft.draftFiles}
            fileKindLabels={fileKindLabels}
            filesLabels={filesLabels}
            flowPath={flowPath}
            identity={identity}
            initialManifest={initialManifest}
            initialTitle={initialTitle}
            initialYaml={initialYaml}
            inspectorEl={inspectorEl}
            labels={labels}
            layout={layout}
            mcpCatalog={mcpCatalog}
            mcpOptions={draft.mcpOptions}
            packageFilesDirty={draft.packageFilesDirty}
            packageId={packageId}
            participantSources={draft.participantSources}
            promptAdapter={draft.promptAdapter}
            promptCatalog={draft.promptCatalog}
            readOnly={readOnly}
            schemaFiles={draft.schemaFiles}
            sessionId={sessionId}
            skillId={skillId}
            topology={topology}
            onCatalogApplied={actions.onAssistantActivity}
            onChangedCount={draft.setChangedCount}
            onCompareElement={(path) => {
              actions.setDivergenceElement(path);
              actions.setDivergenceOpen(true);
            }}
            onCreateArtifact={actions.createArtifact}
            onCreateFlow={() => {
              actions.setCreateFlowError(null);
              actions.setCreateFlowOpen(true);
            }}
            onDraftFilesChange={draft.handleDraftFilesChange}
            onFlowDirtyChange={draft.setFlowEditorDirty}
            onSaveAction={actions.saveAction}
            onSaveDraft={actions.saveDraft}
            onSelectNode={handleNodeSelected}
            onWriteSchemaFile={draft.handleWriteSchemaFile}
            onYamlChange={draft.handleYamlChange}
          />
        </div>

        <LocalEditorAiDrawer
          aiHeader={aiHeader}
          aiOpen={aiOpen}
          assistantBusy={assistantBusy}
          canManageAi={canManage && lockHeldByMe && lockConfirmedByMe}
          draftFiles={draft.draftFiles}
          flowPath={flowPath}
          labels={labels}
          packageId={packageId}
          sessionId={sessionId}
          setInspectorEl={setInspectorEl}
          onActivity={actions.onAssistantActivity}
          onBeforeSend={actions.flushBeforeAssistant}
          onBusyChange={setAssistantBusy}
          onCloseAi={() => setAiOpen(false)}
          onHeaderInfo={setAiHeader}
        />
      </div>
    </div>
  );
}
