"use client";

import type { ReactElement } from "react";
import type { PasteRejectionReason } from "@/lib/attachments/clipboard-images";

import {
  DocumentIcon,
  PhotoIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";
import { useRef } from "react";

import { formatAttachmentBytes } from "@/lib/attachments/clipboard-images";

const ERROR_KEY_BY_REASON: Record<PasteRejectionReason, string> = {
  unsupported_type: "unsupportedType",
  file_too_large: "fileTooLarge",
  too_many_files: "tooManyFiles",
  total_too_large: "totalTooLarge",
  conversion_failed: "conversionFailed",
};

export type ImageAttachButtonProps = Readonly<{
  onFiles: (files: FileList | File[]) => void;
  disabled?: boolean;
  accept?: string;
  multiple?: boolean;
  className?: string;
  testId?: string;
}>;

export function ImageAttachButton({
  onFiles,
  disabled = false,
  accept = "image/png,image/jpeg,image/webp",
  multiple = true,
  className,
  testId = "attach-image-button",
}: ImageAttachButtonProps): ReactElement {
  const t = useTranslations("attachments");
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <>
      <input
        ref={inputRef}
        accept={accept}
        aria-hidden="true"
        className="sr-only"
        disabled={disabled}
        multiple={multiple}
        tabIndex={-1}
        type="file"
        onChange={(event) => {
          const selected = event.currentTarget.files;

          if (selected && selected.length > 0) {
            onFiles(Array.from(selected));
          }
          event.currentTarget.value = "";
        }}
      />
      <button
        aria-label={t("attachImage")}
        className={clsx(
          "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-paper text-ink-2 transition hover:border-amber-line hover:text-ink disabled:cursor-not-allowed disabled:opacity-45",
          className,
        )}
        data-testid={testId}
        disabled={disabled}
        title={t("attachImageTooltip")}
        type="button"
        onClick={() => inputRef.current?.click()}
      >
        <PhotoIcon aria-hidden="true" className="h-4 w-4" />
      </button>
    </>
  );
}

export type PastedImageStripProps = Readonly<{
  files: readonly File[];
  previews: ReadonlyMap<File, string>;
  errorReason: PasteRejectionReason | null;
  onRemove: (index: number) => void;
  disabled?: boolean;
  className?: string;
}>;

export function PastedImageStrip({
  files,
  previews,
  errorReason,
  onRemove,
  disabled = false,
  className,
}: PastedImageStripProps): ReactElement | null {
  const t = useTranslations("attachments");
  const listRef = useRef<HTMLDivElement>(null);

  if (files.length === 0 && !errorReason) return null;

  function handleRemoveClick(index: number): void {
    onRemove(index);
    // Keep keyboard focus within the strip on the adjacent remove control.
    queueMicrotask(() => {
      const remaining = listRef.current?.querySelectorAll<HTMLButtonElement>(
        '[data-testid="pasted-image-remove"]',
      );

      if (!remaining || remaining.length === 0) return;
      const target = remaining[Math.min(index, remaining.length - 1)];

      target?.focus();
    });
  }

  return (
    <div
      ref={listRef}
      className={clsx("flex min-w-0 flex-col gap-1.5", className)}
      data-testid="pasted-image-strip"
    >
      {files.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {files.map((file, index) => {
            const previewUrl = previews.get(file);

            return (
              <div
                key={`${file.name}-${file.size}-${index}`}
                className="group relative flex max-w-[220px] items-center gap-2 rounded-lg border border-line bg-paper p-1.5 pr-7 text-xs text-ink"
                data-testid="pasted-image-item"
              >
                {previewUrl ? (
                  <img
                    alt={file.name}
                    className="h-10 w-10 shrink-0 rounded object-cover"
                    src={previewUrl}
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-ivory text-mute"
                  >
                    <DocumentIcon className="h-5 w-5" />
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-ink">
                    {file.name}
                  </div>
                  <div className="font-mono text-[10.5px] text-mute">
                    {formatAttachmentBytes(file.size)}
                  </div>
                </div>
                <button
                  aria-label={t("removeAttachment", { name: file.name })}
                  className="absolute right-1 top-1 inline-flex h-5 w-5 items-center justify-center rounded text-mute transition hover:bg-ivory hover:text-ink disabled:cursor-not-allowed disabled:opacity-45"
                  data-testid="pasted-image-remove"
                  disabled={disabled}
                  type="button"
                  onClick={() => handleRemoveClick(index)}
                >
                  <XMarkIcon aria-hidden="true" className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      ) : null}
      {errorReason ? (
        <p
          className="text-xs text-danger"
          data-testid="pasted-image-error"
          role="alert"
        >
          {t(ERROR_KEY_BY_REASON[errorReason])}
        </p>
      ) : null}
    </div>
  );
}
