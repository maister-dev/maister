"use client";

import type { ReactElement } from "react";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { LockClosedIcon, UsersIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useId, useState } from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { readApiError } from "@/lib/api-error";
import { PRODUCT_PROJECT_CONVERSATIONS_CHANGED } from "@/lib/scratch-runs/visibility-contract";

export function ScratchVisibilityControl({
  canChange,
  linkedTaskId,
  runId,
  visibility,
}: {
  canChange: boolean;
  linkedTaskId: string | null;
  runId: string;
  visibility: ScratchVisibility;
}): ReactElement {
  const t = useTranslations("scratch");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const feedback = useFeedback();
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPrivate = visibility === "private";
  const blocked = !isPrivate && linkedTaskId !== null;
  const blockedReason = blocked ? t("visibility.linkedCannotHide") : undefined;
  const blockedReasonId = `${titleId}-blocked`;
  const Icon = isPrivate ? LockClosedIcon : UsersIcon;
  const action = isPrivate ? "Share" : "Hide";

  async function confirm(): Promise<void> {
    if (busy || blocked) return;
    setBusy(true);
    setError(null);

    try {
      const response = await fetch(
        `/api/scratch-runs/${encodeURIComponent(runId)}/visibility`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            visibility: isPrivate ? "project" : "private",
          }),
        },
      );

      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return;
      }
      setOpen(false);
      feedback.success({
        message: t("visibility.updated"),
        mutationId: crypto.randomUUID(),
      });
      window.dispatchEvent(new Event(PRODUCT_PROJECT_CONVERSATIONS_CHANGED));
      router.refresh();
    } catch {
      setError(tApiErrors("requestFailed"));
    } finally {
      setBusy(false);
    }
  }

  if (!canChange) {
    return (
      <StatusChip casing="normal" size="md" tone="muted">
        <Icon aria-hidden="true" className="size-4" />
        {t(isPrivate ? "visibility.private" : "visibility.readOnlyProject")}
      </StatusChip>
    );
  }

  return (
    <>
      <span className="inline-flex" title={blockedReason}>
        <Button
          aria-describedby={blocked ? blockedReasonId : undefined}
          aria-expanded={open}
          aria-haspopup="dialog"
          isDisabled={blocked}
          size="sm"
          variant="secondary"
          onPress={() => {
            setError(null);
            setOpen(true);
          }}
        >
          <Icon aria-hidden="true" className="size-4" />
          {t(`visibility.${visibility}`)}
        </Button>
        {blockedReason ? (
          <span className="sr-only" id={blockedReasonId}>
            {blockedReason}
          </span>
        ) : null}
      </span>
      {open && !blocked ? (
        <ConfirmDialog
          body={t(`visibility.confirm${action}Body`)}
          busy={busy}
          cancelLabel={t("cancel")}
          testId="scratch-visibility-confirm"
          title={t(`visibility.confirm${action}Title`)}
          titleId={titleId}
          onClose={() => setOpen(false)}
        >
          {error ? (
            <p className="text-sm text-danger" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button isDisabled={busy} size="sm" onPress={() => setOpen(false)}>
              {t("cancel")}
            </Button>
            <Button
              isDisabled={busy}
              size="sm"
              variant="primary"
              onPress={confirm}
            >
              {t(`visibility.confirm${action}Action`)}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
    </>
  );
}
