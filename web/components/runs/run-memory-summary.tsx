"use client";

import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import {
  InjectedMemoryDisclosure,
  type InjectedMemoryBlockView,
} from "@/components/brain/injected-memory-disclosure";
import { useRunPageStream } from "@/components/runs/run-stream-provider";
import { isLiveRunStatus } from "@/lib/runs/live-inspector";
import { useCoalescedRefresh } from "@/lib/runs/use-coalesced-refresh";

const MEMORY_SUMMARY_REFRESH_COALESCE_MS = 250;

export type RunMemoryContextView = Readonly<{
  runId: string;
  blocks: readonly InjectedMemoryBlockView[];
  agentMemoryHash: string | null;
}>;

export interface RunMemorySummaryProps {
  runId: string;
  initialMemoryContext?: RunMemoryContextView | null;
  runStatus?: string;
}

export function RunMemorySummary({
  runId,
  initialMemoryContext,
  runStatus,
}: RunMemorySummaryProps): ReactElement | null {
  const t = useTranslations("run");
  const live = runStatus ? isLiveRunStatus(runStatus) : false;
  const { workspaceTick } = useRunPageStream(runId, live, { inspector: true });
  const [liveOverride, setLiveOverride] = useState<{
    runId: string;
    initial: RunMemoryContextView | null | undefined;
    value: RunMemoryContextView | null;
  } | null>(null);

  const context =
    liveOverride?.runId === runId &&
    liveOverride.initial === initialMemoryContext
      ? liveOverride.value
      : (initialMemoryContext ?? null);

  const triggerRefresh = useCoalescedRefresh(
    async (signal) => {
      try {
        const res = await fetch(
          `/api/runs/${encodeURIComponent(runId)}/memory-context`,
          { signal },
        );

        if (signal.aborted) return;
        if (!res.ok) {
          // Access to historical sources can change while the inspector is open.
          setLiveOverride({
            runId,
            initial: initialMemoryContext,
            value: null,
          });

          return;
        }
        const next = (await res.json()) as RunMemoryContextView;

        if (signal.aborted) return;
        setLiveOverride({ runId, initial: initialMemoryContext, value: next });
      } catch {
        if (!signal.aborted) {
          setLiveOverride({
            runId,
            initial: initialMemoryContext,
            value: null,
          });
        }
      }
    },
    MEMORY_SUMMARY_REFRESH_COALESCE_MS,
    runId,
  );

  const needsInitialRead = initialMemoryContext === undefined;

  useEffect(() => {
    // The workspace projection includes node-attempt transitions, prompt dispatch and catch-up.
    if (needsInitialRead || (live && workspaceTick)) triggerRefresh();
  }, [live, needsInitialRead, runId, triggerRefresh, workspaceTick]);

  if (!context) return null;

  const hasBlocks = context.blocks.some((block) => block.items.length > 0);
  const showLegacyHash = !hasBlocks && Boolean(context.agentMemoryHash);

  if (!hasBlocks && !showLegacyHash) return null;

  return (
    <section
      className="mt-2 flex flex-col gap-2 rounded-[6px] border border-line bg-paper p-2.5"
      data-testid="run-memory-summary"
    >
      <h3 className="m-0 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
        {t("memorySummary.title")}
      </h3>
      {context.blocks.map((block) =>
        block.items.length > 0 ? (
          <div key={block.snapshotId} className="flex flex-col gap-1">
            {block.nodeAttemptId ? (
              <span className="font-mono text-[10px] text-mute">
                {t("memorySummary.attemptHeading", {
                  attemptId: block.nodeAttemptId.slice(0, 8),
                })}
              </span>
            ) : null}
            <InjectedMemoryDisclosure
              block={block}
              onCurated={triggerRefresh}
            />
          </div>
        ) : null,
      )}
      {showLegacyHash && context.agentMemoryHash ? (
        <p className="m-0 font-mono text-[11px] text-mute">
          {t("memorySummary.legacyHashNote", {
            hash: context.agentMemoryHash.slice(0, 12),
          })}
        </p>
      ) : null}
    </section>
  );
}
