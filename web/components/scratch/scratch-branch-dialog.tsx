"use client";

import type {
  ScratchAttachment,
  ScratchMessage,
} from "@/lib/scratch-runs/dialog";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { ModalSurface } from "@/components/ui/modal";
import { TextareaField } from "@/components/ui/text-field";
import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { attachmentSummary } from "@/lib/scratch-runs/dialog";

function requestUuid(): string {
  // getRandomValues is available on self-hosted HTTP origins as well as HTTPS.
  const bytes = crypto.getRandomValues(new Uint8Array(16));

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function ScratchBranchDialog({
  message,
  attachments,
  onClose,
  onCreated,
}: {
  message: ScratchMessage;
  attachments: readonly ScratchAttachment[];
  onClose: () => void;
  onCreated: (runId: string) => void;
}): ReactElement {
  const t = useTranslations("scratch");
  const tApiErrors = useTranslations("apiErrors");
  const [content, setContent] = useState(message.content);
  const [selected, setSelected] = useState(
    () => new Set(attachments.map(({ id }) => id)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastSubmission = useRef<{ draft: string; requestId: string } | null>(
    null,
  );
  const pending = useRef<AbortController | null>(null);
  const attachmentIds = attachments
    .map(({ id }) => id)
    .filter((id) => selected.has(id));
  const canSend = content.trim().length > 0 || attachmentIds.length > 0;

  useEffect(() => () => pending.current?.abort(), []);

  async function submit(): Promise<void> {
    if (!canSend || pending.current) return;
    const controller = new AbortController();

    pending.current = controller;
    setBusy(true);
    setError(null);
    try {
      const draft = JSON.stringify({ content, attachmentIds });

      if (lastSubmission.current?.draft !== draft)
        lastSubmission.current = { draft, requestId: requestUuid() };
      const { requestId } = lastSubmission.current;
      const response = await fetch(
        `/api/scratch-runs/${encodeURIComponent(message.runId)}/messages/${encodeURIComponent(message.id)}/branch`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, content, attachmentIds }),
          signal: controller.signal,
        },
      );

      if (!response.ok) {
        const body = await readApiErrorBody(response);
        const reason = body?.details?.reason;
        const failure =
          reason === "scratch_checkpoint_unavailable"
            ? t("branch.checkpointUnavailable")
            : reason === "scratch_branch_attachment_unavailable"
              ? t("branch.attachmentUnavailable")
              : apiErrorText(body, tApiErrors);

        if (!controller.signal.aborted) setError(failure);

        return;
      }
      const result: { runId?: string } = await response.json();

      if (typeof result.runId !== "string" || !result.runId)
        throw new TypeError("Scratch branch response is missing runId");
      if (!controller.signal.aborted) onCreated(result.runId);
    } catch {
      if (!controller.signal.aborted) setError(tApiErrors("requestFailed"));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      pending.current = null;
    }
  }

  return (
    <ModalSurface
      isOpen
      busy={busy}
      closeLabel={t("cancel")}
      testId="scratch-branch-dialog"
      title={t("branch.action")}
      onClose={onClose}
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="text-sm text-ink-2">{t("branch.description")}</p>
        <TextareaField
          isDisabled={busy}
          label={t("composerMessageAria")}
          maxLength={60_000}
          rows={6}
          value={content}
          onChange={setContent}
        />
        {attachments.length > 0 ? (
          <fieldset className="flex min-w-0 flex-col gap-1.5">
            <legend className="mb-1 text-sm font-semibold">
              {t("attachments")}
            </legend>
            {attachments.map((attachment) => (
              <CheckboxField
                key={attachment.id}
                isDisabled={busy}
                isSelected={selected.has(attachment.id)}
                labelClassName="break-words"
                onChange={(include) =>
                  setSelected((current) => {
                    const next = new Set(current);

                    if (include) next.add(attachment.id);
                    else next.delete(attachment.id);

                    return next;
                  })
                }
              >
                {attachmentSummary(attachment)}
              </CheckboxField>
            ))}
          </fieldset>
        ) : null}
        {error ? (
          <p className="text-sm text-danger" role="alert">
            {error}
          </p>
        ) : null}
        <div className="flex justify-end gap-2">
          <Button isDisabled={busy} size="sm" onPress={onClose}>
            {t("cancel")}
          </Button>
          <Button
            isDisabled={busy || !canSend}
            size="sm"
            type="submit"
            variant="primary"
          >
            {t(busy ? "sending" : "send")}
          </Button>
        </div>
      </form>
    </ModalSurface>
  );
}
