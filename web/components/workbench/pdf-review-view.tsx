"use client";

import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";

type PdfPage = { number: number; pages: number; url: string };

export function PdfReviewView({
  src,
  label,
}: {
  src: string;
  label: string;
}): ReactElement {
  const t = useTranslations("mediaData");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<PdfPage | null>(null);
  const [failedPage, setFailedPage] = useState<number | null>(null);
  const current = result?.number === page ? result : null;

  useEffect(() => {
    const abort = new AbortController();
    const endpoint = new URL(src, window.location.origin);
    endpoint.searchParams.set("page", String(page));
    let objectUrl: string | undefined;
    void fetch(endpoint, { signal: abort.signal, cache: "no-store" })
      .then(async (response) => {
        const pages = Number(
          response.headers.get("X-Maister-Preview-Page-Count"),
        );
        if (
          !response.ok ||
          !Number.isInteger(pages) ||
          pages < page ||
          pages > 32 ||
          response.headers.get("Content-Type") !== "image/png"
        )
          throw new Error("PDF page is unavailable");
        const image = await response.blob();
        if (abort.signal.aborted) return;
        objectUrl = URL.createObjectURL(image);
        setResult({ number: page, pages, url: objectUrl });
        setFailedPage(null);
      })
      .catch(() => {
        if (!abort.signal.aborted) setFailedPage(page);
      });

    return () => {
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [page, src]);

  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={page === 1}
          onClick={() => setPage(page - 1)}
        >
          {t("previous")}
        </Button>
        <span role="status" className="text-xs">
          {current
            ? t("page", { page, pages: current.pages })
            : t(failedPage === page ? "pageUnavailable" : "loadingPage")}
        </span>
        <Button
          size="sm"
          disabled={!current || page === current.pages}
          onClick={() => setPage(page + 1)}
        >
          {t("next")}
        </Button>
      </div>
      {current ? (
        // This is an inert, bounded page raster loaded from the authorized preview route.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          className="h-auto max-w-full rounded border border-line"
          src={current.url}
          alt={`${label} · ${t("page", { page, pages: current.pages })}`}
        />
      ) : null}
    </div>
  );
}
