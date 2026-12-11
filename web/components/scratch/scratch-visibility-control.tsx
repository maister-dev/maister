"use client";

import type { ReactElement } from "react";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { LockClosedIcon, UsersIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { StatusChip } from "@/components/ui/status-chip";
import { apiErrorText, readApiError } from "@/lib/api-error";
import { readLaunchStream } from "@/lib/runs/launch-progress";
import { PRODUCT_PROJECT_CONVERSATIONS_CHANGED } from "@/lib/scratch-runs/visibility-contract";

export function ScratchVisibilityControl({
  canChange,
  linkedTaskId,
  runId,
  visibility,
  cleanLaunch,
  protectedHistory = false,
}: {
  canChange: boolean;
  linkedTaskId: string | null;
  runId: string;
  visibility: ScratchVisibility;
  cleanLaunch?: { projectId: string; baseBranch: string };
  protectedHistory?: boolean;
}): ReactElement {
  const t = useTranslations("scratch");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();
  const feedback = useFeedback();
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const launchKey = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isPrivate = visibility === "private";
  const blocked = isPrivate ? protectedHistory : linkedTaskId !== null;
  const blockedReason = blocked
    ? t(
        isPrivate
          ? "visibility.protectedHistory"
          : "visibility.linkedCannotHide",
      )
    : undefined;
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

  async function startClean(): Promise<void> {
    if (!cleanLaunch || busy) return;
    setBusy(true);
    setError(null);
    launchKey.current ??= crypto.randomUUID();

    try {
      const response = await fetch("/api/scratch-runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...cleanLaunch,
          visibility: "project",
          launchKey: launchKey.current,
        }),
      });

      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return;
      }
      const streamed = await readLaunchStream<{ runId: string }>(
        response,
        () => {},
      );

      if (!streamed.result || streamed.error) {
        setError(
          streamed.error
            ? apiErrorText(streamed.error, tApiErrors)
            : t("launchInterrupted"),
        );

        return;
      }
      router.push(`/scratch-runs/${encodeURIComponent(streamed.result.runId)}`);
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
      <span className="inline-flex flex-wrap items-center gap-2">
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
          <span className="max-w-64 text-xs text-mute" id={blockedReasonId}>
            {blockedReason}
          </span>
        ) : null}
      </span>
      {isPrivate && cleanLaunch && (
        <Button
          isDisabled={busy}
          size="sm"
          variant="secondary"
          onPress={() => void startClean()}
        >
          {t("visibility.startShared")}
        </Button>
      )}
      {error && !open && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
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
