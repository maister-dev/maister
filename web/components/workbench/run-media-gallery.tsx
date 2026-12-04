"use client";

import type { ReactElement } from "react";
import type { ImageFeedbackDestination } from "./image-feedback-panel";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { isPdfReviewCandidate } from "../../../runtime/passive-media-profile";
import { Button } from "@/components/ui/button";
import { MediaRepresentationView } from "@/components/workbench/media-representation-view";
import { ImageFeedbackPanel } from "@/components/workbench/image-feedback-panel";
import { WebPreviewGallery } from "@/components/workbench/web-preview-gallery";
import { LivePreviewPanel } from "@/components/workbench/live-preview-panel";
import { RecordingGallery } from "@/components/workbench/recording-gallery";
import { visualEvidence } from "@/lib/media-review/visual-evidence";

const responseSchema = z.strictObject({
  items: z.array(
    z.strictObject({
      attachmentId: z.uuid(),
      name: z.string(),
      mediaType: z.string(),
      visualEvidence: visualEvidence.optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
type Gallery = z.infer<typeof responseSchema>;
type Item = Gallery["items"][number];

export function RunMediaGallery({
  runId,
  feedback,
  linked,
}: Readonly<{
  runId: string;
  feedback?: ImageFeedbackDestination;
  linked?: boolean;
}>): ReactElement {
  const t = useTranslations("mediaGallery");
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState<string>();
  const [gallery, setGallery] = useState<Gallery>();
  const [failed, setFailed] = useState(false);
  const [baseline, setBaseline] = useState<Item>();
  const [actual, setActual] = useState<Item>();
  const endpoint = `/api/runs/${encodeURIComponent(runId)}/attachments`;

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    const source = cursor
      ? `${endpoint}?${new URLSearchParams({ cursor })}`
      : endpoint;
    void fetch(source, { signal: abort.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Gallery is unavailable");

        return responseSchema.parse(await response.json());
      })
      .then((next) => {
        if (!abort.signal.aborted) setGallery(next);
      })
      .catch(() => {
        if (!abort.signal.aborted) {
          setFailed(true);
          setBaseline(undefined);
          setActual(undefined);
        }
      });

    return () => abort.abort();
  }, [cursor, endpoint, open]);

  function navigate(next: string | undefined): void {
    setGallery(undefined);
    setFailed(false);
    setCursor(next);
  }

  function selectActual(item: Item): void {
    setActual(item);
    if (baseline || !gallery) return;
    const evidence = item.visualEvidence;
    if (evidence?.role !== "actual" && evidence?.role !== "after") return;
    const expectedRole = evidence.role === "actual" ? "baseline" : "before";
    setBaseline(
      gallery.items.find((candidate) => {
        const match = candidate.visualEvidence;
        return match?.role === expectedRole && match.pair === evidence.pair;
      }),
    );
  }

  return (
    <details
      className="min-w-0 rounded-md border border-line bg-paper p-2"
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        setOpen(event.currentTarget.open);
        setGallery(undefined);
        setFailed(false);
      }}
    >
      <summary className="cursor-pointer text-sm font-semibold">
        {t(linked ? "sourceTitle" : "title")}
      </summary>
      {open ? (
        <div className="mt-2 grid min-w-0 gap-3">
          <WebPreviewGallery key={runId} runId={runId} />
          <LivePreviewPanel runId={runId} />
          <RecordingGallery runId={runId} />
          {failed ? (
            <p role="status" className="text-sm text-mute">
              {t("unavailable")}
            </p>
          ) : null}
          {!failed && !gallery ? (
            <p role="status" className="text-sm text-mute">
              {t("loading")}
            </p>
          ) : null}
          {gallery?.items.length === 0 ? (
            <p role="status" className="text-sm text-mute">
              {t("empty")}
            </p>
          ) : null}
          {gallery?.items.length ? (
            <ul className="grid gap-1">
              {gallery.items.map((item) => (
                <li
                  key={item.attachmentId}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-1 border-b border-line p-1"
                >
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-pressed={actual?.attachmentId === item.attachmentId}
                    onClick={() => selectActual(item)}
                    className="min-w-0 max-w-full"
                  >
                    <span className="truncate">{item.name}</span>
                    {item.visualEvidence ? (
                      <span className="shrink-0 text-xs text-mute">
                        {t(`role.${item.visualEvidence.role}`)}
                      </span>
                    ) : null}
                  </Button>
                  {item.mediaType.startsWith("image/") ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-pressed={
                        baseline?.attachmentId === item.attachmentId
                      }
                      aria-label={t("baselineItem", { name: item.name })}
                      onClick={() =>
                        setBaseline(
                          baseline?.attachmentId === item.attachmentId
                            ? undefined
                            : item,
                        )
                      }
                    >
                      {t("baseline")}
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {cursor || gallery?.nextCursor ? (
            <div className="flex gap-2">
              {cursor ? (
                <Button size="sm" onClick={() => navigate(undefined)}>
                  {t("newest")}
                </Button>
              ) : null}
              {gallery?.nextCursor ? (
                <Button
                  size="sm"
                  onClick={() => navigate(gallery.nextCursor ?? undefined)}
                >
                  {t("older")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {baseline || actual ? (
            <div
              className={
                baseline && actual
                  ? "grid min-w-0 gap-2 md:grid-cols-2"
                  : "grid min-w-0 gap-2"
              }
            >
              {(
                [
                  ["baseline", baseline],
                  ["actual", actual],
                ] as const
              ).map(([role, item]) => {
                if (!item) return null;
                const source = `${endpoint}/${item.attachmentId}/representations`;
                const mediaType = isPdfReviewCandidate(item.name)
                  ? "application/pdf"
                  : item.mediaType;

                return (
                  <section
                    key={`${role}:${item.attachmentId}`}
                    aria-label={t(role)}
                    className="grid min-w-0 gap-2 rounded border border-line p-2"
                  >
                    <h3 className="break-words text-sm font-medium">
                      {t(role)} · {item.name}
                    </h3>
                    <a
                      className="justify-self-start text-sm text-accent underline"
                      href={`${source}/original`}
                    >
                      {t("download")}
                    </a>
                    {mediaType === "application/octet-stream" ? (
                      <p className="text-xs text-mute">{t("downloadOnly")}</p>
                    ) : (
                      <MediaRepresentationView
                        src={`${source}/preview`}
                        label={item.name}
                        mediaType={mediaType}
                      />
                    )}
                    {feedback &&
                    role === "actual" &&
                    (mediaType === "image/png" ||
                      mediaType === "image/jpeg") ? (
                      <ImageFeedbackPanel
                        sourceRunId={runId}
                        attachmentId={item.attachmentId}
                        name={item.name}
                        destination={feedback}
                      />
                    ) : null}
                  </section>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}
