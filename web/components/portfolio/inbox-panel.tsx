"use client";

import type { ReactElement } from "react";
import type { InboxItemView } from "@/lib/queries/inbox";

import { useRouter } from "next/navigation";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";

export interface InboxPanelLabels {
  title: string;
  ariaLabel: string;
  readAll: string;
  readAllBusy: string;
  empty: string;
  company: string;
  run: string;
  eventKind: Record<string, string>;
}

export function InboxPanel({
  items,
  count,
  labels,
}: {
  items: InboxItemView[];
  count: number;
  labels: InboxPanelLabels;
}): ReactElement {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function markRead(itemId: string): Promise<void> {
    await fetch(`/api/inbox/${itemId}/read`, { method: "PATCH" }).catch(
      () => null,
    );
    router.refresh();
  }

  async function readAll(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await fetch("/api/inbox/read-all", { method: "POST" });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label={labels.ariaLabel}
      className="rounded-[12px] border border-line bg-paper p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="font-mono text-[11px] font-bold uppercase tracking-[0.12em] text-mute">
          {labels.title}
          <StatusChip className="ml-2" tone="attention">
            {count}
          </StatusChip>
        </h2>
        {count > 0 ? (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void readAll()}
          >
            {busy ? labels.readAllBusy : labels.readAll}
          </Button>
        ) : null}
      </div>
      {items.length === 0 ? (
        <p className="text-[12px] text-mute">{labels.empty}</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex items-center gap-2.5 rounded-lg border border-line-soft bg-ivory/40 px-2.5 py-1.5 font-mono text-[11px]"
            >
              <span
                aria-hidden
                className={
                  item.read
                    ? "h-1.5 w-1.5 flex-none rounded-full bg-mute-2 opacity-40"
                    : "h-1.5 w-1.5 flex-none rounded-full bg-amber"
                }
              />
              <span className="flex-none text-mute">
                {item.projectName ?? labels.company}
              </span>
              <StatusChip
                casing="normal"
                className="flex-none"
                href={
                  "incidentId" in item
                    ? `/specialist-assignments/${encodeURIComponent(item.assignmentId)}#stand-incident-${encodeURIComponent(item.incidentId)}`
                    : item.assignmentId !== undefined
                      ? `/runs/${item.runId}`
                      : `/projects/${item.projectSlug}/tasks/${item.taskNumber}`
                }
                shape="tag"
                tone="neutral"
                onClick={() => void markRead(item.id)}
              >
                {"incidentId" in item
                  ? labels.eventKind[item.eventKind]
                  : (item.keyRef ?? labels.run)}
              </StatusChip>
              <span className="min-w-0 flex-1 truncate text-ink-2">
                {item.taskTitle}
              </span>
              {"incidentId" in item ? null : (
                <span className="flex-none text-[10px] uppercase tracking-[0.06em] text-mute">
                  {labels.eventKind[item.eventKind] ?? item.eventKind}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
