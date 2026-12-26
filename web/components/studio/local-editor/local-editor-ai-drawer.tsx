"use client";

import type { ScratchHeaderInfo } from "@/components/scratch/scratch-conversation";
import type { LocalPackageEditorLabels } from "@/components/studio/local-editor/local-editor-types";
import type { AuthoredFlowPackageFile } from "@/lib/catalog/authored-types";
import type { ReactElement } from "react";

import { ContextUsageMeter } from "@/components/runs/context-usage-meter";
import { StudioAiTab } from "@/components/studio/studio-ai-tab";
import { Button } from "@/components/ui/button";

/**
 * Single right slot shared by the Studio AI assistant and the node-properties
 * inspector portal target. Both subtrees stay MOUNTED and toggle via `hidden`
 * so the chat keeps its live run across open/close and React Flow's portal
 * target never tears down.
 */
export function LocalEditorAiDrawer({
  packageId,
  sessionId,
  flowPath,
  draftFiles,
  canManageAi,
  aiOpen,
  aiHeader,
  assistantBusy,
  labels,
  onCloseAi,
  onActivity,
  onBeforeSend,
  onBusyChange,
  onHeaderInfo,
  setInspectorEl,
}: {
  packageId: string;
  sessionId: string;
  flowPath: string | null;
  draftFiles: AuthoredFlowPackageFile[];
  canManageAi: boolean;
  aiOpen: boolean;
  aiHeader: ScratchHeaderInfo | null;
  assistantBusy: boolean;
  labels: LocalPackageEditorLabels;
  onCloseAi: () => void;
  onActivity: () => void;
  onBeforeSend: () => Promise<boolean>;
  onBusyChange: (busy: boolean) => void;
  onHeaderInfo: (info: ScratchHeaderInfo | null) => void;
  setInspectorEl: (el: HTMLDivElement | null) => void;
}): ReactElement {
  return (
    <aside
      className={
        aiOpen
          ? "flex w-[clamp(420px,34vw,560px)] min-h-0 shrink-0 flex-col overflow-hidden rounded-xl border border-line bg-paper"
          : "flex min-h-0 shrink-0"
      }
      data-testid="local-editor-right-slot"
    >
      {flowPath !== null ? (
        <div
          className={aiOpen ? "flex min-h-0 flex-1 flex-col" : "hidden"}
          data-testid="local-editor-ai-panel"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-line px-3 py-2">
            <div className="flex min-w-0 items-center gap-2">
              <h2 className="font-mono text-[10px] font-bold uppercase tracking-[0.08em] text-mute">
                {labels.tabAi}
              </h2>
              {aiHeader ? (
                <span
                  className={`rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold uppercase tracking-[0.06em] ${
                    aiHeader.status === "Crashed"
                      ? "border-danger/40 bg-danger-soft text-danger"
                      : ["Done", "Review", "WaitingForUser"].includes(
                            aiHeader.status,
                          )
                        ? "border-accent-4 bg-accent-4-soft text-accent-4"
                        : aiHeader.status === "Abandoned"
                          ? "border-line bg-ivory text-mute"
                          : "border-amber-line bg-amber-soft text-amber"
                  }`}
                  data-testid="local-editor-ai-header-status"
                >
                  {aiHeader.statusLabel}
                </span>
              ) : null}
            </div>
            <div className="flex items-center gap-2">
              {aiHeader ? (
                <div data-testid="local-editor-ai-header-summary">
                  <ContextUsageMeter snapshot={aiHeader.context} />
                </div>
              ) : null}
              {assistantBusy ? (
                <span
                  className="rounded-full border border-amber-line bg-amber-soft px-2 py-0.5 font-mono text-[10px] font-semibold text-amber"
                  data-testid="local-editor-ai-working-panel"
                  role="status"
                >
                  {labels.aiWorking}
                </span>
              ) : null}
              <Button
                aria-label={labels.aiCollapse}
                data-testid="local-editor-ai-close"
                size="sm"
                title={labels.aiCollapse}
                type="button"
                variant="secondary"
                onClick={onCloseAi}
              >
                ✕
              </Button>
            </div>
          </div>
          <div className="min-h-0 flex-1">
            <StudioAiTab
              canManage={canManageAi}
              files={draftFiles}
              focusPath={flowPath}
              labels={labels.ai}
              packageId={packageId}
              sessionId={sessionId}
              onActivity={onActivity}
              onBeforeSend={onBeforeSend}
              onBusyChange={onBusyChange}
              onHeaderInfo={onHeaderInfo}
            />
          </div>
        </div>
      ) : null}
      <div
        ref={setInspectorEl}
        className={aiOpen ? "hidden" : "flex min-h-0"}
        data-testid="local-editor-inspector-column"
      />
    </aside>
  );
}
