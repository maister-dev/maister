"use client";

import type { ScratchHitlError } from "@/components/scratch/conversation/use-scratch-hitl-responder";
import type { TerminalCauseLabels } from "@/components/runs/terminal-cause-notice";
import type { ContextSnapshot } from "@/lib/runs/context-snapshot";
import type {
  ScratchDetail,
  ScratchDialogStatus,
} from "@/lib/scratch-runs/dialog";
import type { ReactElement } from "react";

import { ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";

import { isAcpContextFailureReason } from "../../../../runtime/acp-context-failure";

import { ContextLimitMessage } from "@/components/runs/context-limit-message";
import { ContextUsageMeter } from "@/components/runs/context-usage-meter";
import { TerminalCauseNotice } from "@/components/runs/terminal-cause-notice";
import { apiErrorText } from "@/lib/api-error";
import { errorText } from "@/lib/scratch-runs/dialog";

export function ScratchStatusBanners({
  detail,
  status,
  startupBlocked,
  visibleHitlError,
  error,
  failure,
  compact,
  runnerLabel,
  context,
}: {
  detail: ScratchDetail;
  status: ScratchDialogStatus;
  startupBlocked: boolean;
  visibleHitlError: ScratchHitlError | null;
  error: string | null;
  failure: "transient" | "unavailable" | null;
  compact: boolean;
  runnerLabel?: string;
  context: ContextSnapshot | null;
}): ReactElement {
  const t = useTranslations("scratch");
  const tRun = useTranslations("run");
  const tApiErrors = useTranslations("apiErrors");

  const blockedMetadataReason = detail.scratch.errorMetadata?.reason;
  const blockedReasonKey =
    blockedMetadataReason === "pre_create_deadline_exceeded"
      ? "errors.pre_create_deadline_exceeded"
      : blockedMetadataReason || detail.scratch.errorCode
        ? errorText({
            code: detail.scratch.errorCode ?? undefined,
            reason:
              blockedMetadataReason ?? detail.scratch.errorCode ?? undefined,
          })
        : "errorGeneric";
  const blockedDetail =
    blockedReasonKey !== "errorGeneric"
      ? t(blockedReasonKey)
      : blockedMetadataReason || detail.scratch.errorCode
        ? apiErrorText(
            {
              code: detail.scratch.errorCode ?? undefined,
              reason: blockedMetadataReason,
            },
            tApiErrors,
          )
        : null;

  return (
    <>
      {status === "Crashed" ? (
        <div className="min-w-0 border-t border-line-soft px-4 py-2 text-[12px] leading-[1.5] text-ink-2">
          {detail.run.status === "Failed"
            ? t("recoverRefused.Failed")
            : t("recoverHint")}
          <TerminalCauseNotice
            cause={detail.terminalCause ?? null}
            labels={{
              ...(tRun.raw("terminalCause") as Omit<
                TerminalCauseLabels,
                "codes"
              >),
              codes: (tRun.raw("failure") as Pick<TerminalCauseLabels, "codes">)
                .codes,
            }}
            showTitle={false}
            status={detail.run.status ?? ""}
          />
        </div>
      ) : null}

      {visibleHitlError || error || failure ? (
        <div
          className="mx-4 mt-3 min-w-0 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          role="alert"
        >
          {visibleHitlError
            ? "descriptor" in visibleHitlError
              ? tRun(
                  visibleHitlError.descriptor.key,
                  visibleHitlError.descriptor.values,
                )
              : tRun(visibleHitlError.key)
            : (error ?? t("errorGeneric"))}
          {visibleHitlError &&
          "descriptor" in visibleHitlError &&
          visibleHitlError.descriptor.causeCode ? (
            <p className="mt-1 text-mute">
              {tRun("errorDiagnostic")}:{" "}
              <code>{visibleHitlError.descriptor.causeCode}</code>
            </p>
          ) : null}
        </div>
      ) : null}

      {status === "Starting" && startupBlocked ? (
        <div
          className="mx-4 mt-3 flex min-w-0 items-start gap-2 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          data-testid="scratch-startup-blocked"
          role="alert"
        >
          <ExclamationTriangleIcon
            aria-hidden="true"
            className="mt-0.5 h-4 w-4 shrink-0"
          />
          <div className="min-w-0">
            <p className="font-medium">{t("startupBlockedNotice")}</p>
            {blockedDetail ? (
              <p className="mt-1 text-ink-2">{blockedDetail}</p>
            ) : null}
          </div>
        </div>
      ) : null}

      {status === "WaitingForUser" &&
      detail.scratch.errorMetadata?.cause === "host_pressure" ? (
        <p
          className="mx-4 mt-3 rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12.5px] text-amber"
          data-testid="scratch-host-paused"
          role="status"
        >
          {t("hostPaused")}
        </p>
      ) : null}

      {status === "WaitingForUser" &&
      detail.scratch.errorMetadata?.reason === "prompt_terminal_conflict" ? (
        <div
          className="mx-4 mt-3 rounded-lg border border-danger/40 bg-danger-soft px-3 py-2 text-[12px] leading-[1.5] text-danger"
          data-testid="scratch-turn-quarantined"
          role="alert"
        >
          {t("turnQuarantined")}
          {detail.scratch.errorMetadata.causeCode ? (
            <p className="mt-1 text-mute">
              {tRun("errorDiagnostic")}:{" "}
              <code>{detail.scratch.errorMetadata.causeCode}</code>
            </p>
          ) : null}
        </div>
      ) : null}

      {status === "Running" &&
      detail.scratch.errorMetadata?.reason === "scratch_dispatch_unknown" ? (
        <p
          className="mx-4 mt-3 rounded-[8px] border border-amber-line bg-amber-soft px-3 py-2 text-[12.5px] text-amber"
          data-testid="scratch-dispatch-unknown"
          role="alert"
        >
          {t("dispatchUnknown")}
        </p>
      ) : null}

      {isAcpContextFailureReason(detail.scratch.errorMetadata?.reason) ? (
        <p
          className="mx-4 mt-3 text-sm text-danger"
          data-testid="scratch-context-limit"
          role="status"
        >
          <ContextLimitMessage reason={detail.scratch.errorMetadata.reason} />
        </p>
      ) : null}

      {!compact ? (
        <div className="border-t border-line-soft px-4 pt-2">
          {runnerLabel ? (
            <p className="text-xs text-mute">{runnerLabel}</p>
          ) : null}
          <ContextUsageMeter snapshot={context} />
        </div>
      ) : null}
    </>
  );
}
