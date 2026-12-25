"use client";

import type { DialogueAttachmentSummary } from "@/components/attachments/message-image-attachments";
import type { ScratchDetail } from "@/lib/scratch-runs/dialog";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { MessageImageAttachments } from "@/components/attachments/message-image-attachments";
import { attachmentSummary } from "@/lib/scratch-runs/dialog";

// Matches runtime/object-integrity.ts MAX_OBJECT_RESPONSE_BYTES without pulling
// Buffer-using helpers into the client bundle.
const MAX_INLINE_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;

export function groupAttachmentsByMessage(
  attachments: ScratchDetail["attachments"] | undefined,
): Map<string, ScratchDetail["attachments"]> {
  const result = new Map<string, ScratchDetail["attachments"]>();

  for (const attachment of attachments ?? []) {
    if (!attachment.messageId) continue;
    const list = result.get(attachment.messageId) ?? [];

    list.push(attachment);
    result.set(attachment.messageId, list);
  }

  return result;
}

export function ScratchMessageAttachmentsList({
  runId,
  attachments,
}: {
  runId: string;
  attachments: ScratchDetail["attachments"];
}): ReactElement | null {
  const tPreview = useTranslations("livePreview");

  if (attachments.length === 0) return null;

  const imageAttachments: DialogueAttachmentSummary[] = [];
  const otherAttachments: ScratchDetail["attachments"] = [];

  for (const attachment of attachments) {
    if (
      attachment.kind === "uploaded_file" &&
      !attachment.livePreviewCapture &&
      (attachment.mimeType === "image/png" ||
        attachment.mimeType === "image/jpeg") &&
      (attachment.byteSize === null ||
        attachment.byteSize <= MAX_INLINE_IMAGE_PREVIEW_BYTES)
    ) {
      imageAttachments.push({
        id: attachment.id,
        fileName: attachment.fileName ?? attachment.label ?? "image",
        mimeType: attachment.mimeType,
        byteSize: attachment.byteSize ?? 0,
        previewUrl: `/api/scratch-runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(attachment.id)}/preview`,
      });
    } else {
      otherAttachments.push(attachment);
    }
  }

  return (
    <>
      {imageAttachments.length > 0 ? (
        <MessageImageAttachments attachments={imageAttachments} />
      ) : null}
      {otherAttachments.length > 0 ? (
        <ul className="mt-2 flex list-none flex-col gap-1 p-0">
          {otherAttachments.map((attachment) => (
            <li
              key={attachment.id}
              className="rounded-md border border-line bg-paper/70 px-2 py-1 font-mono text-[10.5px] text-mute"
            >
              {attachment.livePreviewCapture ? (
                <a
                  className="underline focus-visible:ring-2"
                  href={`/api/scratch-runs/${encodeURIComponent(runId)}/captures/${encodeURIComponent(attachment.id)}`}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  {tPreview(
                    "openCapture",
                    attachment.livePreviewCapture.viewport,
                  )}
                </a>
              ) : attachment.kind === "uploaded_file" ? (
                <a
                  className="underline focus-visible:ring-2"
                  download={attachment.fileName ?? undefined}
                  href={`/api/scratch-runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(attachment.id)}/preview?view=original`}
                >
                  {attachmentSummary(attachment)}
                </a>
              ) : (
                <>
                  {attachment.kind}: {attachmentSummary(attachment)}
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
