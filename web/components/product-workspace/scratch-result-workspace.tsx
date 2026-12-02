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
  productPresentation,
  runnerLabel,
  ...workspace
}: Omit<
  ComponentProps<typeof ResultWorkspace>,
  "canAnnotate" | "followupProjectSlug" | "canShare"
> & {
  canAct: boolean;
  productPresentation: boolean;
  runnerLabel?: string;
}): ReactElement {
  const [status, setStatus] = useState<ScratchDialogStatus | null>(null);
  const onHeaderInfo = useCallback(
    (info: ScratchHeaderInfo | null) => setStatus(info?.status ?? null),
    [],
  );
  const canWork = productPresentation && Boolean(workspace.handoff);
  const terminal =
    status === "Review" ||
    status === "Done" ||
    status === "Crashed" ||
    status === "Abandoned";

  return (
    <ResultWorkspace
      {...workspace}
      canAnnotate={
        canWork &&
        status !== null &&
        (canSend(status) || canSendWhileBusy(status))
      }
      canShare={productPresentation}
      followupProjectSlug={
        canWork && terminal ? workspace.handoff?.projectSlug : undefined
      }
    >
      {children}
      <div id="scratch-conversation" tabIndex={-1}>
        <ScratchConversation
          canAct={canAct}
          productPresentation={productPresentation}
          runId={workspace.runId}
          runnerLabel={runnerLabel}
          onHeaderInfo={productPresentation ? onHeaderInfo : undefined}
        />
      </div>
    </ResultWorkspace>
  );
}
