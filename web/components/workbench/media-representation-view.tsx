"use client";

import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { isDelimitedMediaType } from "../../../runtime/passive-media-profile";

import { Button } from "@/components/ui/button";
import { MediaDataView } from "@/components/workbench/media-data-view";
import { PdfReviewView } from "@/components/workbench/pdf-review-view";
import { RecordingView } from "@/components/workbench/recording-view";

export function MediaRepresentationView({
  src,
  mediaType,
  label,
}: Readonly<{
  src: string;
  mediaType: string;
  label: string;
}>): ReactElement | null {
  const t = useTranslations("structuredAsk");
  const mediaText = useTranslations("mediaData");
  const [zoom, setZoom] = useState<number | null>(null);
  const [imageWidth, setImageWidth] = useState<number>();
  const [grid, setGrid] = useState(false);
  const [text, setText] = useState<{ body: string; truncated: boolean } | null>(null);
  const [failure, setFailure] = useState(false);
  const dataType = mediaType === "application/json" || isDelimitedMediaType(mediaType) ? mediaType : null;
  const isText = mediaType === "text/plain" || dataType !== null;

  useEffect(() => {
    if (!isText) return;
    const controller = new AbortController();
    void fetch(src, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));

        return {
          body: await response.text(),
          truncated: response.headers.get("X-Maister-Preview-Truncated") === "true",
        };
      })
      .then((value) => {
        if (!controller.signal.aborted) setText(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailure(true);
      });

    return () => controller.abort();
  }, [isText, src]);

  if (failure)
    return (
      <p role="status" className="text-sm text-mute">
        {t("unavailable")}
      </p>
    );
  if (mediaType === "application/pdf")
    return <PdfReviewView key={src} src={src} label={label} />;
  if (mediaType === "video/webm" || mediaType === "video/mp4")
    return <RecordingView key={src} src={src} label={label} />;
  if (mediaType === "image/png" || mediaType === "image/jpeg")
    return (
      <div className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="secondary" onClick={() => setZoom(zoom === null ? 100 : null)}>
            {t(zoom === null ? "actualMediaSize" : "fitMedia")}
          </Button>
          {zoom !== null ? (
            <label className="flex items-center gap-2 text-xs">
              <input type="range" min={25} max={200} step={5} value={zoom} aria-label={mediaText("zoom")}
                onChange={(event) => setZoom(event.currentTarget.valueAsNumber)} />
              <output>{zoom}%</output>
            </label>
          ) : null}
          <Button type="button" size="sm" variant="ghost" aria-pressed={grid} onClick={() => setGrid(!grid)}>
            {mediaText("transparentBackground")}
          </Button>
        </div>
        {/* eslint-disable jsx-a11y-x/no-noninteractive-tabindex -- Keyboard users can scroll the zoomed image. */}
        <div className="max-h-[60vh] overflow-auto" role="region" aria-label={label} tabIndex={zoom === null ? undefined : 0}>
          {/* eslint-enable jsx-a11y-x/no-noninteractive-tabindex */}
          {/* The source is an authorized bounded raster representation. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={label}
            onError={() => setFailure(true)}
            onLoad={(event) => setImageWidth(event.currentTarget.naturalWidth)}
            style={{
              ...(zoom !== null && imageWidth && { width: imageWidth * zoom / 100 }),
              ...(grid && {
                backgroundImage: "repeating-conic-gradient(var(--line) 0% 25%, var(--paper) 0% 50%)",
                backgroundSize: "16px 16px",
              }),
            }}
            className={
              zoom === null
                ? "h-auto max-h-[60vh] max-w-full object-contain"
                : "h-auto max-w-none"
            }
          />
        </div>
      </div>
    );
  if (mediaType === "text/html")
    return (
      <iframe
        sandbox=""
        referrerPolicy="no-referrer"
        className="h-80 w-full border border-line"
        title={label}
        src={src}
      />
    );
  if (!isText || text === null) return null;
  if (dataType) return <MediaDataView key={src} text={text.body} mediaType={dataType} truncated={text.truncated} />;

  return (
    <>
      {text.truncated ? <p role="status" className="text-sm text-mute">{mediaText("truncated")}</p> : null}
      <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all text-xs">
        {text.body}
      </pre>
    </>
  );
}
