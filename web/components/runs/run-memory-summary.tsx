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
  const { eventCount } = useRunPageStream(
    runId,
    live || initialMemoryContext === undefined,
  );
  const [liveOverride, setLiveOverride] = useState<{
    runId: string;
    value: RunMemoryContextView;
  } | null>(null);

  const context =
    liveOverride?.runId === runId
      ? liveOverride.value
      : (initialMemoryContext ?? null);

  const triggerRefresh = useCoalescedRefresh(
    async (signal) => {
      try {
        const res = await fetch(
          `/api/runs/${encodeURIComponent(runId)}/memory-context`,
          { signal },
        );

        if (signal.aborted || !res.ok) return;
        const next = (await res.json()) as RunMemoryContextView;

        if (signal.aborted) return;
        setLiveOverride({ runId, value: next });
      } catch {
        // Keep the last good snapshot if refresh fails.
      }
    },
    MEMORY_SUMMARY_REFRESH_COALESCE_MS,
    runId,
  );

  useEffect(() => {
    if (initialMemoryContext !== undefined) return;

    const controller = new AbortController();

    void fetch(`/api/runs/${encodeURIComponent(runId)}/memory-context`, {
      signal: controller.signal,
    })
      .then(async (res) => {
        if (controller.signal.aborted || !res.ok) return;
        const next = (await res.json()) as RunMemoryContextView;

        if (!controller.signal.aborted) {
          setLiveOverride({ runId, value: next });
        }
      })
      .catch(() => {
        // Graceful fallback when memory context is unavailable.
      });

    return () => controller.abort();
  }, [initialMemoryContext, runId]);

  useEffect(() => {
    if (!live || eventCount === 0) return;

    triggerRefresh();
  }, [eventCount, live, triggerRefresh]);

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
            <InjectedMemoryDisclosure block={block} />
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
