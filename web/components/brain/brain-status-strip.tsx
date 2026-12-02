"use client";

import type { ReactElement } from "react";

import { ArrowPathIcon, Cog6ToothIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { useFeedback } from "@/components/feedback/feedback-provider";
import { Button } from "@/components/ui/button";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip } from "@/components/ui/status-chip";
import { isMaisterErrorCode, MaisterError } from "@/lib/errors-core";

export interface BrainStatusView {
  retrievalMode: "hybrid" | "lexical-only";
  indexedCount: number;
  chunkCount?: number;
  lastIndexedAt: string | null;
  embeddingModel?: string | null;
  embeddingDimensions?: number | null;
}

export interface BrainStatusStripProps {
  status: BrainStatusView;
  projectSlug?: string;
  settingsHref?: string;
  onReindex?: () => Promise<void>;
  className?: string;
}

function reindexErrorKey(
  error: unknown,
):
  | "statusStrip.errorAccess"
  | "statusStrip.errorConflict"
  | "statusStrip.errorUnavailable"
  | "statusStrip.errorFailed" {
  if (error instanceof MaisterError) {
    if (
      error.code === "UNAUTHORIZED" ||
      error.code === "UNAUTHENTICATED" ||
      error.code === "ACCOUNT_INACTIVE" ||
      error.code === "PASSWORD_CHANGE_REQUIRED"
    ) {
      return "statusStrip.errorAccess";
    }
    if (error.code === "CONFLICT") {
      return "statusStrip.errorConflict";
    }
    if (
      error.code === "EXECUTOR_UNAVAILABLE" ||
      error.code === "EMBEDDING_UNAVAILABLE"
    ) {
      return "statusStrip.errorUnavailable";
    }
  }

  return "statusStrip.errorFailed";
}

export function BrainStatusStrip({
  className,
  onReindex,
  projectSlug,
  settingsHref = "/settings",
  status,
}: BrainStatusStripProps): ReactElement {
  const t = useTranslations("knowledge");
  const router = useRouter();
  const feedback = useFeedback();
  const [pending, setPending] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const isHybrid = status.retrievalMode === "hybrid";
  const canReindex = Boolean(onReindex || projectSlug);

  async function handleReindex(): Promise<void> {
    if (pending || !canReindex) return;
    setPending(true);
    setErrorKey(null);

    try {
      if (onReindex) {
        await onReindex();
      } else if (projectSlug) {
        const response = await fetch(
          `/api/projects/${encodeURIComponent(projectSlug)}/brain/sources/reindex`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          },
        );

        if (!response.ok) {
          const payload: unknown = await response.json().catch(() => null);
          const code =
            typeof payload === "object" && payload !== null && "code" in payload
              ? payload.code
              : null;

          throw new MaisterError(
            isMaisterErrorCode(code) ? code : "CRASH",
            "Reindex request refused",
          );
        }
      }
      router.refresh();
      feedback.success({
        mutationId: `brain:reindex:success:${crypto.randomUUID()}`,
        message: t("statusStrip.reindexStarted"),
      });
    } catch (error) {
      const key = reindexErrorKey(error);

      setErrorKey(key);
      feedback.error({
        mutationId: `brain:reindex:error:${crypto.randomUUID()}`,
        message: t(key),
      });
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      className={clsx(
        "flex flex-col gap-1.5 rounded-lg border border-line bg-paper px-3 py-2 text-xs",
        className,
      )}
      data-testid="brain-status-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusChip
            casing="normal"
            size="sm"
            tone={isHybrid ? "good" : "attention"}
          >
            {isHybrid
              ? t("statusStrip.modeHybrid")
              : t("statusStrip.modeLexical")}
          </StatusChip>
          <span className="text-ink-2">
            {t("statusStrip.indexedRecords", { count: status.indexedCount })}
          </span>
          {typeof status.chunkCount === "number" ? (
            <span className="text-mute">
              · {t("statusStrip.indexedChunks", { count: status.chunkCount })}
            </span>
          ) : null}
          <span className="text-mute">
            · {t("statusStrip.lastIndexedLabel")}:{" "}
            {status.lastIndexedAt ? (
              <LocalTime iso={status.lastIndexedAt} />
            ) : (
              <span>{t("statusStrip.neverIndexed")}</span>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isHybrid ? (
            <Link
              className="inline-flex items-center gap-1 text-xs font-medium text-amber underline-offset-2 hover:underline"
              href={settingsHref}
            >
              <Cog6ToothIcon className="h-3.5 w-3.5" />
              {t("statusStrip.openSettings")}
            </Link>
          ) : null}
          {canReindex ? (
            <Button
              data-testid="brain-status-reindex"
              isDisabled={pending}
              size="sm"
              variant="secondary"
              onClick={() => void handleReindex()}
            >
              <ArrowPathIcon
                className={clsx("h-3.5 w-3.5", pending && "animate-spin")}
              />
              {pending
                ? t("statusStrip.reindexing")
                : t("statusStrip.reindexNow")}
            </Button>
          ) : null}
        </div>
      </div>

      {errorKey ? (
        <p className="text-[11px] text-danger" role="alert">
          {t(errorKey)}
        </p>
      ) : null}
    </div>
  );
}
