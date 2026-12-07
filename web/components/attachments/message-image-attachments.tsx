"use client";

import type { ReactElement } from "react";

import {
  ArrowDownTrayIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useModalA11y } from "@/components/use-modal-a11y";
import { formatAttachmentBytes } from "@/lib/attachments/clipboard-images";

const FOCUS_RING =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber focus-visible:ring-offset-1 focus-visible:ring-offset-paper";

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
  attachments,
  activeIndex,
  onSelectIndex,
  onClose,
}: Readonly<{
  attachments: readonly DialogueAttachmentSummary[];
  activeIndex: number;
  onSelectIndex: (index: number) => void;
  onClose: () => void;
}>): ReactElement | null {
  const t = useTranslations("attachments");
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [failedId, setFailedId] = useState<string | null>(null);
  const attachment = attachments[activeIndex];
  const byteUnits = {
    b: t("unitBytes"),
    kb: t("unitKilobytes"),
    mb: t("unitMegabytes"),
  };

  useModalA11y(dialogRef, onClose, Boolean(attachment));

  // Ensure initial focus lands on the Close button rather than the Download link.
  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  // Close cleanly if the underlying list shrinks past the active index.
  useEffect(() => {
    if (attachments.length === 0 || activeIndex >= attachments.length) {
      onClose();
    }
  }, [activeIndex, attachments.length, onClose]);

  const selectIndex = useCallback(
    (nextIndex: number) => {
      setFailedId(null);
      onSelectIndex(nextIndex);
    },
    [onSelectIndex],
  );

  useEffect(() => {
    if (attachments.length <= 1) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        selectIndex(
          (activeIndex - 1 + attachments.length) % attachments.length,
        );
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        selectIndex((activeIndex + 1) % attachments.length);
      }
    }
    document.addEventListener("keydown", onKeyDown);

    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeIndex, attachments.length, selectIndex]);

  if (typeof document === "undefined" || !attachment) return null;

  const downloadHref =
    attachment.downloadUrl ?? originalHref(attachment.previewUrl);
  const imageFailed = failedId === attachment.id;

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-4"
      data-testid="message-image-lightbox-backdrop"
    >
      <button
        aria-label={t("closePreview")}
        className="absolute inset-0 cursor-default bg-black/70"
        tabIndex={-1}
        type="button"
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        aria-label={attachment.fileName}
        aria-modal="true"
        className="relative z-10 flex max-h-[90vh] max-w-[90vw] flex-col gap-3 rounded-xl border border-line bg-paper p-4 shadow-xl"
        data-testid="message-image-lightbox"
        role="dialog"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-4">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-ink">
              {attachment.fileName}
            </div>
            <span aria-live="polite" className="sr-only">
              {attachment.fileName}
              {attachments.length > 1
                ? ` (${activeIndex + 1}/${attachments.length})`
                : ""}
            </span>
            <div className="font-mono text-[11px] text-mute">
              {formatAttachmentBytes(attachment.byteSize, byteUnits)}
              {attachment.width && attachment.height
                ? ` · ${attachment.width}×${attachment.height}`
                : ""}
              {attachments.length > 1
                ? ` · ${activeIndex + 1}/${attachments.length}`
                : ""}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {attachments.length > 1 ? (
              <>
                <button
                  aria-label={t("previousAttachment")}
                  className={clsx(
                    "inline-flex h-8 w-8 items-center justify-center rounded-md border border-line text-ink-2 transition hover:bg-ivory hover:text-ink",
                    FOCUS_RING,
                  )}
                  data-testid="message-image-lightbox-prev"
                  type="button"
                  onClick={() =>
                    selectIndex(
                      (activeIndex - 1 + attachments.length) %
                        attachments.length,
                    )
                  }
                >
                  <ChevronLeftIcon aria-hidden="true" className="h-4 w-4" />
                </button>
                <button
                  aria-label={t("nextAttachment")}
                  className={clsx(
                    "inline-flex h-8 w-8 items-center justify-center rounded-md border border-line text-ink-2 transition hover:bg-ivory hover:text-ink",
                    FOCUS_RING,
                  )}
                  data-testid="message-image-lightbox-next"
                  type="button"
                  onClick={() =>
                    selectIndex((activeIndex + 1) % attachments.length)
                  }
                >
                  <ChevronRightIcon aria-hidden="true" className="h-4 w-4" />
                </button>
              </>
            ) : null}
            <a
              className={clsx(
                "inline-flex items-center gap-1.5 rounded-md border border-line bg-ivory px-2.5 py-1.5 text-xs font-medium text-ink transition hover:border-amber-line",
                FOCUS_RING,
              )}
              download={attachment.fileName}
              href={downloadHref}
            >
              <ArrowDownTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
              {t("downloadOriginal")}
            </a>
            <button
              ref={closeButtonRef}
              aria-label={t("closePreview")}
              className={clsx(
                "inline-flex h-8 w-8 items-center justify-center rounded-md border border-line text-ink-2 transition hover:bg-ivory hover:text-ink",
                FOCUS_RING,
              )}
              type="button"
              onClick={onClose}
            >
              <XMarkIcon aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex min-h-0 items-center justify-center overflow-auto rounded-lg bg-ivory p-2">
          {imageFailed ? (
            <div
              className="flex flex-col items-center gap-2 px-6 py-8 text-center text-xs text-mute"
              data-testid="message-image-lightbox-error"
              role="status"
            >
              <span>{t("previewLoadFailed")}</span>
              <a
                className={clsx(
                  "inline-flex items-center gap-1.5 rounded-md border border-line bg-paper px-2.5 py-1.5 font-medium text-ink transition hover:border-amber-line",
                  FOCUS_RING,
                )}
                download={attachment.fileName}
                href={downloadHref}
              >
                <ArrowDownTrayIcon aria-hidden="true" className="h-3.5 w-3.5" />
                {t("downloadOriginal")}
              </a>
            </div>
          ) : (
            <img
              alt={attachment.fileName}
              className="max-h-[75vh] max-w-full rounded object-contain"
              src={attachment.previewUrl}
              onError={() => setFailedId(attachment.id)}
            />
          )}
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
  className = "mt-2",
}: MessageImageAttachmentsProps): ReactElement | null {
  const t = useTranslations("attachments");
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [failedThumbIds, setFailedThumbIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const close = useCallback(() => setActiveIndex(null), []);
  const byteUnits = {
    b: t("unitBytes"),
    kb: t("unitKilobytes"),
    mb: t("unitMegabytes"),
  };

  if (attachments.length === 0) return null;

  return (
    <>
      <div
        className={clsx(
          "flex flex-wrap items-center gap-2",
          className,
        )}
        data-testid="message-image-attachments"
      >
        {attachments.map((attachment, index) => (
          <button
            key={attachment.id}
            aria-label={t("previewAttachment", { name: attachment.fileName })}
            className={clsx(
              "group flex max-w-[200px] items-center gap-2 rounded-lg border border-line bg-paper p-1.5 text-left transition hover:border-amber-line",
              FOCUS_RING,
            )}
            data-testid="message-image-thumb"
            type="button"
            onClick={() => setActiveIndex(index)}
          >
            {failedThumbIds.has(attachment.id) ? (
              <span
                aria-hidden="true"
                className="flex h-12 w-12 shrink-0 items-center justify-center rounded border border-line bg-ivory font-mono text-[10px] font-semibold uppercase text-mute"
                data-testid="message-image-thumb-fallback"
              >
                IMG
              </span>
            ) : (
              <img
                alt=""
                className="h-12 w-12 shrink-0 rounded object-cover"
                loading="lazy"
                src={attachment.previewUrl}
                onError={() =>
                  setFailedThumbIds((prev) => {
                    if (prev.has(attachment.id)) return prev;
                    const next = new Set(prev);

                    next.add(attachment.id);

                    return next;
                  })
                }
              />
            )}
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium text-ink">
                {attachment.fileName}
              </span>
              <span className="block font-mono text-[10.5px] text-mute">
                {formatAttachmentBytes(attachment.byteSize, byteUnits)}
              </span>
            </span>
          </button>
        ))}
      </div>
      {activeIndex !== null ? (
        <ImagePreviewLightbox
          activeIndex={activeIndex}
          attachments={attachments}
          onClose={close}
          onSelectIndex={setActiveIndex}
        />
      ) : null}
    </>
  );
}
