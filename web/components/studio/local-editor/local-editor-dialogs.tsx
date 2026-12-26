"use client";

import type { LocalPackageEditorLabels } from "@/components/studio/local-editor/local-editor-types";
import type { DivergenceCutOption } from "@/components/studio/upstream-divergence-drawer";
import type { CreateFlowInput } from "@/lib/local-packages/create-flow-contract";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { ChangeReviewDialog } from "@/components/studio/change-review-dialog";
import { CreateFlowDialog } from "@/components/studio/create-flow-dialog";
import {
  buildImportDialogLabels,
  ImportDialog,
} from "@/components/studio/import-dialog";
import { PublishDialog } from "@/components/studio/publish-dialog";
import { UpstreamDivergenceDrawer } from "@/components/studio/upstream-divergence-drawer";

export function LocalEditorDialogs({
  packageId,
  sessionId,
  labels,
  importing,
  reviewOpen,
  divergenceOpen,
  divergence,
  divergenceElement,
  publishOpen,
  createFlowOpen,
  createFlowBusy,
  createFlowError,
  onCloseImport,
  onImported,
  onCloseReview,
  onCommitted,
  onCloseDivergence,
  onClosePublish,
  onCloseCreateFlow,
  onSubmitNewFlow,
}: {
  packageId: string;
  sessionId: string;
  labels: LocalPackageEditorLabels;
  importing: boolean;
  reviewOpen: boolean;
  divergenceOpen: boolean;
  divergence: { cuts: DivergenceCutOption[] } | null;
  divergenceElement: string | null;
  publishOpen: boolean;
  createFlowOpen: boolean;
  createFlowBusy: boolean;
  createFlowError: string | null;
  onCloseImport: () => void;
  onImported: () => void;
  onCloseReview: () => void;
  onCommitted: () => void;
  onCloseDivergence: () => void;
  onClosePublish: () => void;
  onCloseCreateFlow: () => void;
  onSubmitNewFlow: (flow: CreateFlowInput) => Promise<void>;
}): ReactElement {
  const tStudio = useTranslations("studio");

  return (
    <>
      {importing ? (
        <ImportDialog
          labels={buildImportDialogLabels(tStudio)}
          packageId={packageId}
          sessionId={sessionId}
          onClose={onCloseImport}
          onImported={onImported}
        />
      ) : null}

      {reviewOpen ? (
        <ChangeReviewDialog
          diffViewLabels={labels.diffView}
          labels={labels.changeReview}
          packageId={packageId}
          sessionId={sessionId}
          onClose={onCloseReview}
          onCommitted={onCommitted}
        />
      ) : null}

      {divergenceOpen && divergence ? (
        <UpstreamDivergenceDrawer
          cuts={divergence.cuts}
          diffViewLabels={labels.diffView}
          element={divergenceElement}
          packageId={packageId}
          onClose={onCloseDivergence}
        />
      ) : null}

      {publishOpen ? (
        <PublishDialog packageId={packageId} onClose={onClosePublish} />
      ) : null}

      {createFlowOpen ? (
        <CreateFlowDialog
          busy={createFlowBusy}
          mode="add-flow"
          requestError={createFlowError}
          onClose={onCloseCreateFlow}
          onSubmit={async (value) => {
            if (value.mode !== "add-flow") return;
            await onSubmitNewFlow(value.flow);
          }}
        />
      ) : null}
    </>
  );
}
