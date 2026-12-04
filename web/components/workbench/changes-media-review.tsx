"use client";

import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { isPdfReviewCandidate, passiveMediaTypeForPath } from "../../../runtime/passive-media-profile";
import { recordingMediaTypeForPath } from "../../../runtime/recording-media";
import { MediaRepresentationView } from "./media-representation-view";

const manifestSchema = z.strictObject({
  workspaceId: z.string(),
  witness: z.string(),
  before: z.string().nullable(),
  after: z.string().nullable(),
});

export function ChangesMediaReview({
  runId,
  path,
}: Readonly<{
  runId: string;
  path: string;
}>): ReactElement {
  const t = useTranslations("structuredAsk");
  const endpoint = `/api/runs/${encodeURIComponent(runId)}/changes/media`;
  const [expanded, setExpanded] = useState(false);
  const [manifest, setManifest] = useState<z.infer<
    typeof manifestSchema
  > | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    void fetch(`${endpoint}?${new URLSearchParams({ path })}`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));

        return manifestSchema.parse(await response.json());
      })
      .then((result) => {
        if (!controller.signal.aborted) setManifest(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });

    return () => controller.abort();
  }, [endpoint, expanded, path]);

  return (
    <details
      className="shrink-0 border-b border-line bg-paper p-2"
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        setExpanded(event.currentTarget.open);
        setManifest(null);
        setFailed(false);
      }}
    >
      <summary className="cursor-pointer text-sm font-medium text-ink focus-visible:outline">
        {t("compareMedia")}
      </summary>
      {expanded && failed ? (
        <p role="status" className="text-sm text-mute">
          {t("unavailable")}
        </p>
      ) : null}
      {expanded && manifest ? (
        <div className="mt-2 grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
          {(
            [
              ["base", "beforeMedia", manifest.before],
              ["worktree", "afterMedia", manifest.after],
            ] as const
          ).map(([side, label, file]) => {
            const mediaType = file ? isPdfReviewCandidate(file) ? "application/pdf"
              : passiveMediaTypeForPath(file) ?? recordingMediaTypeForPath(file) : null;
            return (
              <section
                key={side}
                className="min-w-0 rounded-md border border-line p-2"
                aria-label={t(label)}
              >
                <h3 className="text-xs font-medium text-mute">{t(label)}</h3>
                {file && mediaType ? (
                  <MediaRepresentationView
                    label={`${t(label)} · ${file}`}
                    mediaType={mediaType}
                    src={`${endpoint}?${new URLSearchParams({ path: file, workspaceId: manifest.workspaceId, witness: manifest.witness, side })}`}
                  />
                ) : (
                  <p className="text-xs text-mute">
                    {t(file ? "unavailable" : "absentMediaSide")}
                  </p>
                )}
              </section>
            );
          })}
        </div>
      ) : null}
    </details>
  );
}
