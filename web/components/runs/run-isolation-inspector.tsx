"use client";

import type {
  RunIsolationProjection,
  RunIsolationSlot,
} from "@/lib/execution-isolation/run-projection-contract";
import type { ReactElement } from "react";

import { useEffect, useState } from "react";

import { useRunPageStream } from "@/components/runs/run-stream-provider";

export type RunIsolationInspectorLabels = {
  heading: string;
  unavailable: string;
  checking: string;
  class: Record<RunIsolationSlot["class"], string>;
  status: Record<RunIsolationSlot["status"], string>;
  os: Record<NonNullable<RunIsolationSlot["os"]>, string>;
  workspace: Record<NonNullable<RunIsolationSlot["workspace"]>, string>;
  retirement: Record<RunIsolationSlot["retirement"], string>;
  limitingLayer: Record<NonNullable<RunIsolationSlot["limitingLayer"]>, string>;
  action: Record<NonNullable<RunIsolationSlot["action"]>, string>;
};

type Props = {
  runId: string;
  initial: RunIsolationProjection;
  labels: RunIsolationInspectorLabels;
};

type Refresh = {
  runId: string;
  initial: RunIsolationProjection;
  tick: number;
  value: RunIsolationProjection | null;
};

export function RunIsolationInspector({
  runId,
  initial,
  labels,
}: Props): ReactElement | null {
  const { isolationTick = 0, status } = useRunPageStream(runId, false);
  const [refresh, setRefresh] = useState<Refresh | null>(null);

  useEffect(() => {
    if (status !== "open" || isolationTick === 0) return;

    const controller = new AbortController();
    const { signal } = controller;

    async function read(): Promise<void> {
      let value: RunIsolationProjection | null = null;

      try {
        const response = await fetch(
          `/api/runs/${encodeURIComponent(runId)}/isolation`,
          { signal, cache: "no-store" },
        );

        if (response.ok) {
          const { isolation } = (await response.json()) as {
            isolation?: RunIsolationProjection;
          };

          if (isolation?.version === 1 && Array.isArray(isolation.slots))
            value = isolation;
        }
      } catch {
        // Hide the earlier proof when the authorized snapshot cannot be read.
      }

      if (!signal.aborted)
        setRefresh({ runId, initial, tick: isolationTick, value });
    }

    void read();

    return () => controller.abort();
  }, [initial, isolationTick, runId, status]);

  const current =
    refresh?.runId === runId &&
    refresh.initial === initial &&
    refresh.tick === isolationTick
      ? refresh.value
      : undefined;
  const evidence =
    status === "closed"
      ? null
      : isolationTick === 0
        ? initial
        : status === "open"
          ? current
          : undefined;

  if (evidence?.slots.length === 0) return null;

  return (
    <section
      aria-label={labels.heading}
      className="mb-2 rounded-[6px] border border-line bg-paper p-2"
      data-testid="run-isolation-inspector"
    >
      <h3 className="font-mono text-[10px] uppercase text-mute">
        {labels.heading}
      </h3>
      {evidence ? (
        <ul className="mt-2 flex list-none flex-col gap-2 p-0 text-[13px] text-ink">
          {evidence.slots.map((slot) => (
            <li
              key={slot.slotKey}
              className="border-b border-line pb-2 last:border-0 last:pb-0"
            >
              <p className="font-medium">
                {labels.class[slot.class]} · {labels.status[slot.status]}
              </p>
              {slot.os ? <p>{labels.os[slot.os]}</p> : null}
              {slot.workspace ? (
                <p>{labels.workspace[slot.workspace]}</p>
              ) : null}
              {slot.class === "isolated" ? (
                <p>{labels.retirement[slot.retirement]}</p>
              ) : null}
              {slot.limitingLayer ? (
                <p>{labels.limitingLayer[slot.limitingLayer]}</p>
              ) : null}
              {slot.action ? <p>{labels.action[slot.action]}</p> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[13px] text-mute" role="status">
          {evidence === null ? labels.unavailable : labels.checking}
        </p>
      )}
    </section>
  );
}
