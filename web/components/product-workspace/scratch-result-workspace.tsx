"use client";

import type { ComponentProps, ReactElement } from "react";
import type { ScratchDialogStatus } from "@/lib/scratch-runs/dialog";

import { useCallback, useState } from "react";

import { ResultWorkspace } from "./result-workspace";

import {
  ScratchConversation,
  type ScratchHeaderInfo,
} from "@/components/scratch/scratch-conversation";
import { canSend, canSendWhileBusy } from "@/lib/scratch-runs/dialog";

export function ScratchResultWorkspace({
  children,
  canAct,
  isOwn,
  lessonAudience,
  productPresentation,
  runnerLabel,
  ...workspace
}: Omit<
  ComponentProps<typeof ResultWorkspace>,
  "canAnnotate" | "canSendImageFeedback" | "followupProjectSlug" | "canShare"
> & {
  canAct: boolean;
  isOwn: boolean;
  lessonAudience?: "project" | "personal";
  productPresentation: boolean;
  runnerLabel?: string;
}): ReactElement {
  const [status, setStatus] = useState<ScratchDialogStatus | null>(null);
  const onHeaderInfo = useCallback(
    (info: ScratchHeaderInfo | null) => setStatus(info?.status ?? null),
    [],
  );
  const canWork = productPresentation && Boolean(workspace.handoff);
  const canAnnotate = canWork && status !== null &&
    (canSend(status) || canSendWhileBusy(status));
  const terminal =
    status === "Review" ||
    status === "Done" ||
    status === "Crashed" ||
    status === "Abandoned";

  return (
    <ResultWorkspace
      {...workspace}
      canAnnotate={canAnnotate}
      canSendImageFeedback={canAct && isOwn && canAnnotate}
      canShare={productPresentation}
      followupProjectSlug={
        canWork && terminal ? workspace.handoff?.projectSlug : undefined
      }
    >
      {children}
      <div id="scratch-conversation" tabIndex={-1}>
        <ScratchConversation
          canAct={canAct}
          lessonAudience={lessonAudience}
          productPresentation={productPresentation}
          runId={workspace.runId}
          runnerLabel={runnerLabel}
          onHeaderInfo={productPresentation ? onHeaderInfo : undefined}
        />
      </div>
    </ResultWorkspace>
  );
}
