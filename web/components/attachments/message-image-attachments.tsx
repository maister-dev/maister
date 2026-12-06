"use client";

import type { ReactElement } from "react";

import { ArrowDownTrayIcon, XMarkIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import { useCallback, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useModalA11y } from "@/components/use-modal-a11y";
import { formatAttachmentBytes } from "@/lib/attachments/clipboard-images";

export type DialogueAttachmentSummary = Readonly<{
  id: string;
  fileName: string;
  mediaType?: string;
  mimeType?: string;
  byteSize: number;
  width?: number | null;
  height?: number | null;
  previewUrl: string;
  downloadUrl?: string;
}>;

function originalHref(previewUrl: string): string {
  const separator = previewUrl.includes("?") ? "&" : "?";

  return `${previewUrl}${separator}view=original`;
}

function ImagePreviewLightbox({
  attachment,
  onClose,
}: Readonly<{
  attachment: DialogueAttachmentSummary;
  onClose: () => void;
}>): ReactElement | null {
  const t = useTranslations("attachments");
  const dialogRef = useRef<HTMLDivElement>(null);

  useModalA11y(dialogRef, onClose, true);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      data-testid="message-image-lightbox-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        aria-label={attachment.fileName}
        aria-modal="true"
        className="flex max-h-[90vh] max-w-[90vw] flex-col gap-3 rounded-xl border border-line bg-paper p-4 shadow-xl"
        data-testid="message-image-lightbox"
        role="dialog"
      >
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="truncate text-sm font-medium text-ink">
              {attachment.fileName}
            </div>
            <div className="font-mono text-[11px] text-mute">
              {formatAttachmentBytes(attachment.byteSize)}
              {attachment.width && attachment.height
                ? ` · ${attachment.width}×${attachment.height}`
                : ""}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <a
              className="inline-flex items-center gap-1.5 rounded-md border border-line bg-ivory px-2.5 py-1.5 text-xs font-medium text-ink transition hover:border-amber-line"
              download={attachment.fileName}
              href={attachment.downloadUrl ?? originalHref(attachment.previewUrl)}
            >
              <ArrowDownTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("downloadOriginal")}
            </a>
            <button
              aria-label={t("closePreview")}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-line text-ink-2 transition hover:bg-ivory hover:text-ink"
              type="button"
              onClick={onClose}
            >
              <XMarkIcon aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex min-h-0 items-center justify-center overflow-auto rounded-lg bg-ivory p-2">
          <img
            alt={attachment.fileName}
            className="max-h-[75vh] max-w-full rounded object-contain"
            src={attachment.previewUrl}
          />
        </div>
      </div>
    </div>,
    document.body,
  );
}

export type MessageImageAttachmentsProps = Readonly<{
  attachments: readonly DialogueAttachmentSummary[];
  className?: string;
}>;

export function MessageImageAttachments({
  attachments,
  className,
}: MessageImageAttachmentsProps): ReactElement | null {
  const t = useTranslations("attachments");
  const [active, setActive] = useState<DialogueAttachmentSummary | null>(null);
  const close = useCallback(() => setActive(null), []);

  if (attachments.length === 0) return null;

  return (
    <>
      <div
        className={clsx("mt-2 flex flex-wrap items-center gap-2", className)}
        data-testid="message-image-attachments"
      >
        {attachments.map((attachment) => (
          <button
            key={attachment.id}
            aria-label={t("previewAttachment", { name: attachment.fileName })}
            className="group flex max-w-[200px] items-center gap-2 rounded-lg border border-line bg-paper p-1.5 text-left transition hover:border-amber-line"
            data-testid="message-image-thumb"
            type="button"
            onClick={() => setActive(attachment)}
          >
            <img
              alt={attachment.fileName}
              className="h-12 w-12 shrink-0 rounded object-cover"
              loading="lazy"
              src={attachment.previewUrl}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium text-ink">
                {attachment.fileName}
              </span>
              <span className="block font-mono text-[10.5px] text-mute">
                {formatAttachmentBytes(attachment.byteSize)}
              </span>
            </span>
          </button>
        ))}
      </div>
      {active ? (
        <ImagePreviewLightbox attachment={active} onClose={close} />
      ) : null}
    </>
  );
}
