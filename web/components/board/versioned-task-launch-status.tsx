"use client";

import type { ReactElement } from "react";
import type { RunStreamLifecycleKind } from "@/lib/run-stream-controller";
import type { TaskLaunchV2Receipt } from "@/lib/tasks/launch-v2-receipt";
import type { useTaskLaunchIntent } from "./use-task-launch-intent";

import { ArrowPathIcon, XMarkIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { useEffect, useState } from "react";

import { taskLaunchReasonKey } from "./task-launch-intent-status";

import { RunStreamLiveness } from "@/components/feedback/run-stream-liveness";
import { useLibrarian } from "@/components/librarian/librarian-provider";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { TASK_LAUNCH_V2_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";

export function VersionedTaskLaunchStatus({
  assignedName,
  busy,
  intent,
  open,
  receipt,
  replacementBlocker,
  onReplace,
  onReset,
}: {
  assignedName?: string;
  busy: boolean;
  intent: ReturnType<typeof useTaskLaunchIntent>;
  open: boolean;
  receipt: TaskLaunchV2Receipt;
  replacementBlocker?: string;
  onReplace?: (receipt: TaskLaunchV2Receipt) => void;
  onReset?: () => void;
}): ReactElement {
  const t = useTranslations("launch");
  const [attempt, setAttempt] = useState(0);
  const [liveness, setLiveness] =
    useState<RunStreamLifecycleKind>("connecting");
  const { refresh } = intent;
  const registerLaunchStream = useLibrarian()?.registerLaunchStream;
  const complete =
    Boolean(intent.versionedLifecycle?.settlement) ||
    ["cancelled", "expired", "failed", "replaced"].includes(receipt.kind);
  const canChange =
    !intent.attempt &&
    !complete &&
    !(receipt.kind === "bound" && receipt.runId);

  useEffect(() => {
    if (open && !complete) return registerLaunchStream?.();
  }, [open, complete, registerLaunchStream]);

  useEffect(() => {
    if (!open || busy || complete) return;
    const source = new EventSource(
      `/api/task-launch-intents/${encodeURIComponent(receipt.requestId)}`,
    );

    source.onopen = () => setLiveness("live");
    source.onerror = () =>
      setLiveness(
        source.readyState === EventSource.CLOSED
          ? "disconnected"
          : "reconnecting",
      );
    source.addEventListener("receipt", () => {
      void refresh();
    });
    source.addEventListener("access-ended", () => {
      source.close();
      void refresh();
    });

    return () => source.close();
  }, [attempt, open, busy, complete, receipt.requestId, refresh]);

  return (
    <div aria-live="polite" className="flex flex-col gap-3">
      <p>
        {t(
          `stageDStatus.${intent.versionedLifecycle?.settlement ? "settled" : receipt.kind}`,
        )}
      </p>
      {["pendingSource", "held", "expired"].includes(receipt.kind) &&
      intent.versionedLifecycle ? (
        <p>
          {t("stageDSourceDeadline", {
            ref: intent.versionedLifecycle.source.requestedRef,
          })}{" "}
          <LocalTime iso={intent.versionedLifecycle.source.deadline} />
        </p>
      ) : null}
      {"reason" in receipt &&
      receipt.kind !== "pendingSource" &&
      receipt.kind !== "replaced" &&
      receipt.kind !== "cancelled" ? (
        <p>{t(taskLaunchReasonKey(receipt.reason))}</p>
      ) : null}
      {"readinessDetail" in receipt && receipt.readinessDetail ? (
        <p>{t(`stageDWait.${receipt.readinessDetail}`)}</p>
      ) : (receipt.kind === "accepted" || receipt.kind === "bound") &&
        receipt.queueReason ? (
        <p>{t(`stageDWait.${receipt.queueReason}`)}</p>
      ) : null}
      {intent.versionedLifecycle?.settlement &&
      !intent.versionedLifecycle.settlement.runId ? (
        <p>
          {t("stageDOriginalRun", {
            run: intent.versionedLifecycle.settlement.originalRunId,
          })}
        </p>
      ) : null}
      {receipt.kind === "bound" ? (
        <>
          <p className="break-all">
            {t("stageDAssignedHost", {
              host: assignedName ?? receipt.actualExecutionHostId,
            })}
            {assignedName && assignedName !== receipt.actualExecutionHostId ? (
              <code className="ml-2 text-xs">
                {receipt.actualExecutionHostId}
              </code>
            ) : null}
          </p>
          {receipt.runId ? (
            <Link
              className="break-all underline"
              href={`/runs/${encodeURIComponent(receipt.runId)}`}
            >
              {t("stageDOpenRun")} <code>{receipt.runId}</code>
            </Link>
          ) : null}
        </>
      ) : null}
      {intent.uncertain ? (
        <p role="alert">{t("admission.uncertain")}</p>
      ) : null}
      {intent.errorReason &&
      intent.errorReason !== "launch_response_unknown" ? (
        <p role="alert">{t(taskLaunchReasonKey(intent.errorReason))}</p>
      ) : null}
      {!complete ? (
        <RunStreamLiveness
          labels={{
            live: t("admission.live"),
            disconnected: t("admission.disconnected"),
            reconnecting: t("admission.reconnecting"),
            reconnect: t("admission.reconnect"),
          }}
          liveness={liveness}
          onReconnect={() => {
            setLiveness("connecting");
            setAttempt((value) => value + 1);
          }}
        />
      ) : null}
      {canChange && replacementBlocker ? (
        <p className="rounded-md border border-attention/40 bg-attention-soft px-3 py-2 text-sm text-attention" role="alert">
          {t("replacementUnavailable", { reason: replacementBlocker })}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {intent.uncertain ? (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void intent.retryRequest()}
          >
            <ArrowPathIcon aria-hidden="true" className="size-4" />
            {t("admission.retryRequest")}
          </Button>
        ) : (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void intent.refresh()}
          >
            <ArrowPathIcon aria-hidden="true" className="size-4" />
            {t("stageDRefresh")}
          </Button>
        )}
        {canChange && onReplace ? (
          <Button
            disabled={busy || Boolean(replacementBlocker)}
            size="sm"
            type="button"
            variant="primary"
            onClick={() => onReplace(receipt)}
          >
            {t("stageDReplace")}
          </Button>
        ) : null}
        {receipt.kind === "replaced" && receipt.successorRequestId ? (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => void intent.refresh()}
          >
            {t("stageDSuccessor")}
          </Button>
        ) : null}
        {complete && onReset ? (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onReset}
          >
            {t("stageDNewLaunch")}
          </Button>
        ) : null}
        {canChange ? (
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="danger-soft"
            onClick={() => {
              void intent.submit(
                `/api/task-launch-intents/${encodeURIComponent(receipt.requestId)}/cancel`,
                { expectedStateVersion: receipt.stateVersion },
                TASK_LAUNCH_V2_MEDIA_TYPE,
              );
            }}
          >
            <XMarkIcon aria-hidden="true" className="size-4" />
            {t("stageDCancel")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
