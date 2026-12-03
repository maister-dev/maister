"use client";

import type { ReactElement } from "react";

import { Cog6ToothIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { BrainSourceReindexAllAction } from "@/components/brain/project-brain-actions";
import { LocalTime } from "@/components/ui/local-time";
import { StatusChip } from "@/components/ui/status-chip";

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
  className?: string;
}

export function BrainStatusStrip({
  className,
  projectSlug,
  settingsHref,
  status,
}: BrainStatusStripProps): ReactElement {
  const t = useTranslations("knowledge");
  const isHybrid = status.retrievalMode === "hybrid";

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
          {!isHybrid && settingsHref ? (
            <Link
              className="inline-flex items-center gap-1 text-xs font-medium text-amber underline-offset-2 hover:underline"
              href={settingsHref}
            >
              <Cog6ToothIcon className="h-3.5 w-3.5" />
              {t("statusStrip.openSettings")}
            </Link>
          ) : null}
          {projectSlug ? (
            <BrainSourceReindexAllAction
              disabled={false}
              label={t("statusStrip.reindexNow")}
              slug={projectSlug}
              testId="brain-status-reindex"
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
