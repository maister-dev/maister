"use client";

import type { ReactElement } from "react";
import type {
  AdminActiveSlot,
  AdminActiveSlotType,
} from "@/lib/execution-host/admin-status";

import { StopIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";

import { formatDuration } from "@/components/admin/observability-format";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";

const slotTypeLabels = {
  private_scratch: "activeSlots.typePrivateScratch",
  project_scratch: "activeSlots.typeProjectScratch",
  flow: "activeSlots.typeFlow",
  agent: "activeSlots.typeAgent",
} as const satisfies Record<AdminActiveSlotType, string>;

const slotColumns = [
  "type",
  "author",
  "project",
  "status",
  "elapsed",
  "execution",
  "usage",
  "actions",
] as const;

function StopSlotButton({ runId }: { runId: string }): ReactElement {
  const t = useTranslations("adminExecutionHost");
  const tCommon = useTranslations("common");
  const tStatus = useTranslations("run.runStatus");
  const router = useRouter();
  const feedback = useFeedback();
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const stopLabel = t("activeSlots.stopButton", { runId });

  async function stop(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(
        `/api/admin/execution-host/slots/${encodeURIComponent(runId)}/stop`,
        { method: "POST" },
      );

      if (!response.ok) {
        if (response.status === 409) {
          const body: {
            code?: unknown;
            details?: { reason?: unknown; runStatus?: unknown };
          } = await response.json();
          const detail = body?.details;

          if (
            body?.code === "CONFLICT" &&
            detail?.reason === "slot_already_settled" &&
            typeof detail.runStatus === "string" &&
            tStatus.has(detail.runStatus)
          ) {
            feedback.error({
              message: t("activeSlots.stopAlreadySettled", {
                status: tStatus(detail.runStatus),
              }),
              mutationId: `admin-stop-already-settled:${runId}:${detail.runStatus}`,
            });
            setOpen(false);
            router.refresh();

            return;
          }
        }
        setError(true);

        return;
      }

      feedback.success({
        message: t("activeSlots.stopSuccess"),
        mutationId: `admin-stop-slot:${runId}`,
      });
      setOpen(false);
      router.refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button
        isIconOnly
        aria-label={stopLabel}
        size="sm"
        title={stopLabel}
        type="button"
        variant="danger-soft"
        onPress={() => {
          setError(false);
          setOpen(true);
        }}
      >
        <StopIcon aria-hidden="true" className="size-4" />
      </Button>
      {open ? (
        <ConfirmDialog
          body={t("activeSlots.stopConfirmBody", { runId })}
          busy={busy}
          cancelLabel={tCommon("cancel")}
          testId="active-slot-stop-confirmation"
          title={t("activeSlots.stopConfirmTitle")}
          titleId={titleId}
          onClose={() => setOpen(false)}
        >
          {error ? (
            <p className="text-sm text-danger" role="alert">
              {t("activeSlots.stopFailed")}
            </p>
          ) : null}
          <Button
            isDisabled={busy}
            type="button"
            variant="danger"
            onPress={() => void stop()}
          >
            {t("activeSlots.stopConfirmAction")}
          </Button>
        </ConfirmDialog>
      ) : null}
    </>
  );
}

export function ExecutionHostActiveSlots({
  slots,
}: {
  slots: readonly AdminActiveSlot[];
}): ReactElement {
  const t = useTranslations("adminExecutionHost");
  const tStatus = useTranslations("run.runStatus");
  const missing = t("missing");

  if (slots.length === 0)
    return (
      <p className="px-5 py-6 text-sm text-mute">{t("activeSlots.empty")}</p>
    );

  return (
    <div className="overflow-x-auto">
      <table
        aria-label={t("activeSlots.title")}
        className="w-full text-left text-sm"
      >
        <thead className="border-b border-line bg-ivory/50 text-xs text-mute">
          <tr>
            {slotColumns.map((column) => (
              <th key={column} className="px-3 py-2 font-medium" scope="col">
                {t(`activeSlots.fields.${column}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line text-ink-2">
          {slots.map((slot) => (
            <tr key={slot.runId}>
              <td className="px-3 py-3">
                <StatusChip casing="normal" tone="neutral">
                  {t(slotTypeLabels[slot.type])}
                </StatusChip>
                {slot.canOpen && slot.href ? (
                  <Link
                    className="mt-1 block text-link underline"
                    href={slot.href}
                    prefetch={false}
                  >
                    {slot.title ??
                      t("activeSlots.runId", { runId: slot.runId })}
                  </Link>
                ) : null}
                {!slot.canOpen || !slot.href || slot.title ? (
                  <code className="mt-1 block break-all text-xs text-mute">
                    {t("activeSlots.runId", { runId: slot.runId })}
                  </code>
                ) : null}
              </td>
              <td className="px-3 py-3">
                {slot.author?.name ?? slot.author?.email ?? missing}
              </td>
              <td className="px-3 py-3">{slot.project?.name ?? missing}</td>
              <td className="whitespace-nowrap px-3 py-3">
                {tStatus.has(slot.status) ? tStatus(slot.status) : missing}
              </td>
              <td className="whitespace-nowrap px-3 py-3 font-mono">
                {formatDuration(slot.elapsedMs, missing)}
              </td>
              <td className="whitespace-nowrap px-3 py-3 font-mono">
                {formatDuration(slot.executionMs, missing)}
              </td>
              <td className="whitespace-nowrap px-3 py-3">
                {t("activeSlots.tokenCount", { count: slot.usage.totalTokens })}
              </td>
              <td className="px-3 py-3">
                {slot.canOperationalStop ? (
                  <StopSlotButton runId={slot.runId} />
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
