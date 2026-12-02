"use client";

import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";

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
  const [actualSize, setActualSize] = useState(false);
  const [text, setText] = useState<string | null>(null);
  const [failure, setFailure] = useState(false);
  const isText = mediaType === "text/plain" || mediaType === "application/json";

  useEffect(() => {
    if (!isText) return;
    const controller = new AbortController();
    void fetch(src, { cache: "no-store", signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status));

        return response.text();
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
  if (mediaType === "image/png" || mediaType === "image/jpeg")
    return (
      <div className="grid min-w-0 gap-2">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="justify-self-start"
          onClick={() => setActualSize(!actualSize)}
        >
          {t(actualSize ? "fitMedia" : "actualMediaSize")}
        </Button>
        <div className="max-h-[60vh] overflow-auto">
          {/* The source is an authorized bounded raster representation. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={src}
            alt={label}
            onError={() => setFailure(true)}
            className={
              actualSize
                ? "max-w-none"
                : "h-auto max-h-[60vh] max-w-full object-contain"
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
  return (
    <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all text-xs">
      {text}
    </pre>
  );
}
