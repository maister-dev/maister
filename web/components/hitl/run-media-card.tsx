"use client";

import type { ReactElement } from "react";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { MediaRepresentationView } from "@/components/workbench/media-representation-view";

const metadata = z.object({
  name: z.string(),
  previewMediaType: z.string().optional(),
  representations: z.array(
    z.object({ kind: z.string(), mediaType: z.string() }),
  ),
});
type Metadata = z.infer<typeof metadata>;

export function RunMediaCard({
  runId,
  attachmentId,
}: Readonly<{ runId: string; attachmentId: string }>): ReactElement {
  const endpoint = `/api/runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(attachmentId)}`;
  return <AttachmentMediaCard endpoint={endpoint} />;
}

export function AttachmentMediaCard({ endpoint }: Readonly<{ endpoint: string }>): ReactElement {
  const t = useTranslations("structuredAsk");
  const preview = `${endpoint}/representations/preview`;
  const card = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [item, setItem] = useState<Metadata | null>(null);
  const [failed, setFailed] = useState(false);
  const mediaType = item?.previewMediaType ?? item?.representations.find(
    ({ kind }) => kind === "original",
  )?.mediaType;

  useEffect(() => {
    if (!open) return;
    const element = card.current;
    if (!element) return;
    const close = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      opener.current?.focus();
    };
    element.addEventListener("keydown", close);

    return () => element.removeEventListener("keydown", close);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void fetch(endpoint, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));

        return metadata.parse(await response.json());
      })
      .then((value) => {
        if (!controller.signal.aborted) setItem(value);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });

    return () => controller.abort();
  }, [endpoint, open]);

  return (
    <div
      ref={card}
      className="grid min-w-0 gap-2 rounded-lg border border-line bg-paper p-2"
    >
      <Button
        ref={opener}
        type="button"
        size="sm"
        variant="secondary"
        className="justify-self-start"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open) {
            setItem(null);
            setFailed(false);
          }
        }}
      >
        {open ? t("closeMedia") : t("openMedia")}
      </Button>
      {open && failed ? (
        <div role="status" className="text-sm text-mute">
          {t("unavailable")}
        </div>
      ) : null}
      {open && !item && !failed ? (
        <p role="status" className="text-sm text-mute">{t("loadingMedia")}</p>
      ) : null}
      {open && item && !failed ? (
        <>
          <span className="break-all text-sm text-ink">{item.name}</span>
          <a
            className="justify-self-start text-sm text-accent underline"
            href={`${endpoint}/representations/original`}
          >
            {t("downloadMedia")}
          </a>
          {mediaType ? (
            <MediaRepresentationView
              key={preview}
              src={preview}
              mediaType={mediaType}
              label={item.name}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
