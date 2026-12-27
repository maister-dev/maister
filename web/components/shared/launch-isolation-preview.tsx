"use client";

import type { TaskIsolationPreview } from "@/lib/tasks/launch-isolation";
import type { ReactElement } from "react";

import { useId } from "react";
import { useTranslations } from "next-intl";

import { StatusChip, type StatusChipTone } from "@/components/ui/status-chip";
import { taskLaunchReasonKey } from "@/lib/tasks/launch-reason";

export type LaunchIsolationSlotMeta = Readonly<{
  slotKey: string;
  label: string;
}>;

type PreviewSlot = TaskIsolationPreview["slots"][number];

export function resolveIsolationSlotLabel(
  slotKey: string,
  slots?: readonly LaunchIsolationSlotMeta[],
): string {
  if (!slots?.length) return slotKey;

  const stripped = slotKey.startsWith("session:") ? slotKey.slice(8) : slotKey;
  const prefixed = slotKey.startsWith("session:")
    ? slotKey
    : `session:${slotKey}`;
  const match = slots.find(
    (slot) =>
      slot.slotKey === slotKey ||
      slot.slotKey === prefixed ||
      slot.slotKey === stripped ||
      slot.label === slotKey ||
      slot.label === stripped,
  );

  return match?.label ?? slotKey;
}

function slotChipTone(slot: PreviewSlot): StatusChipTone {
  if (slot.eligible) {
    return slot.class === "isolated" ? "good" : "neutral";
  }

  return slot.class === "isolated" ? "danger" : "attention";
}

function slotChipGlyph(slot: PreviewSlot): string {
  if (slot.eligible) {
    return slot.class === "isolated" ? "✓" : "·";
  }

  return slot.class === "isolated" ? "✗" : "▲";
}

export function LaunchIsolationPreview({
  isolation,
  slotsMeta,
  headingId,
}: {
  isolation: TaskIsolationPreview | null | undefined;
  slotsMeta?: readonly LaunchIsolationSlotMeta[];
  headingId?: string;
}): ReactElement | null {
  const t = useTranslations("launch");
  const fallbackId = useId();
  const titleId = headingId ?? `${fallbackId}-isolation`;

  if (!isolation?.slots.length) return null;

  return (
    <section
      aria-labelledby={titleId}
      className="space-y-2"
      data-testid="launch-isolation-preview"
    >
      <h3 className="font-medium" id={titleId}>
        {t("isolationPreview.title")}
      </h3>
      <ul className="space-y-2">
        {isolation.slots.map((slot) => (
          <li key={slot.slotKey} className="space-y-1">
            {isolation.slots.length > 1 ? (
              <p className="font-medium">
                {resolveIsolationSlotLabel(slot.slotKey, slotsMeta)}
              </p>
            ) : null}
            <div>
              <StatusChip
                casing="normal"
                className="max-w-full whitespace-normal text-left"
                tone={slotChipTone(slot)}
              >
                <span aria-hidden="true">{slotChipGlyph(slot)}</span>
                <span>
                  {t(
                    `isolationPreview.${slot.class}${slot.eligible ? "" : "Unavailable"}`,
                  )}
                </span>
              </StatusChip>
            </div>
            {slot.limitingLayer ? (
              <p className="text-xs text-mute">
                {t("isolationPreview.limitingLayer")}{" "}
                {t(`isolationPreview.layer.${slot.limitingLayer}`)}
              </p>
            ) : null}
            {slot.reason ? (
              <p className="text-xs text-danger" role="alert">
                {t(taskLaunchReasonKey(slot.reason))}
              </p>
            ) : null}
            {slot.action ? (
              <p className="text-xs text-ink-2">
                {t(`isolationPreview.action.${slot.action}`)}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
