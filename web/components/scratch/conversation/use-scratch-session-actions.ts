"use client";

import type {
  ComposerAttachment,
  ScratchDialogStatus,
} from "@/lib/scratch-runs/dialog";

import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useCallback, useState } from "react";

import { apiErrorText, readApiErrorBody } from "@/lib/api-error";
import { livePreviewDraftReceipt } from "@/lib/product-workspace/live-preview-draft";
import {
  canSendWhileBusy,
  errorText,
  recoverErrorText,
} from "@/lib/scratch-runs/dialog";

export function useScratchSessionActions({
  runId,
  status,
  messageEndpoint,
  messageBodyExtras,
  recoverEndpoint,
  interruptEndpoint,
  onBeforeSend,
  onMessageSettled,
  navigateLatest,
  setError,
}: {
  runId: string;
  status: ScratchDialogStatus;
  messageEndpoint?: string;
  messageBodyExtras?: Record<string, unknown>;
  recoverEndpoint?: string | null;
  interruptEndpoint?: string;
  onBeforeSend?: () => Promise<boolean>;
  onMessageSettled?: () => void;
  navigateLatest: () => Promise<void>;
  setError: (next: string | null) => void;
}) {
  const t = useTranslations("scratch");
  const tApiErrors = useTranslations("apiErrors");
  const router = useRouter();

  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [deliveryNotice, setDeliveryNotice] = useState<
    "steered" | "queued" | null
  >(null);
  const [noticeStatus, setNoticeStatus] = useState(status);

  if (noticeStatus !== status) {
    setNoticeStatus(status);
    if (!canSendWhileBusy(status)) setDeliveryNotice(null);
  }

  const resolvedMessageEndpoint =
    messageEndpoint ?? `/api/scratch-runs/${runId}/messages`;
  const resolvedRecoverEndpoint =
    recoverEndpoint === undefined
      ? `/api/scratch-runs/${runId}/recover`
      : recoverEndpoint;
  const resolvedInterruptEndpoint =
    interruptEndpoint ?? `/api/scratch-runs/${runId}/interrupt`;

  const sendMessage = useCallback(
    async (payload: {
      content: string;
      attachments: ComposerAttachment[];
      files: File[];
      requestId?: string;
    }): Promise<boolean> => {
      if (onBeforeSend && !(await onBeforeSend())) return false;
      setPendingAction("send");
      setError(null);

      const attachments = payload.attachments
        .map((attachment) => ({
          kind: attachment.kind,
          label: attachment.label.trim() || undefined,
          value: attachment.value.trim(),
        }))
        .filter((attachment) => attachment.value.length > 0);

      try {
        const body = {
          content: payload.content,
          ...(attachments.length > 0 ? { attachments } : {}),
          ...(messageEndpoint === undefined && payload.requestId
            ? { requestId: payload.requestId }
            : {}),
          ...(messageBodyExtras ?? {}),
        };
        const requestInit: RequestInit =
          payload.files.length > 0
            ? (() => {
                const formData = new FormData();

                formData.set("payload", JSON.stringify(body));
                for (const [index, file] of payload.files.entries()) {
                  formData.append("files", file);
                  const receipt = livePreviewDraftReceipt(file);

                  if (receipt) {
                    formData.set(`livePreviewCapture.${index}`, receipt);
                  }
                }

                return { method: "POST", body: formData };
              })()
            : {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
              };
        const response = await fetch(resolvedMessageEndpoint, requestInit);

        if (!response.ok) {
          const errBody = await readApiErrorBody(response);
          const scratchKey = errorText(errBody);

          if (scratchKey !== "errorGeneric") {
            setError(t(scratchKey));
          } else if (response.status === 413) {
            setError(
              apiErrorText(
                errBody ?? {
                  code: "CONFIG",
                  details: { reason: "payload_too_large" },
                },
                tApiErrors,
              ),
            );
          } else {
            setError(apiErrorText(errBody, tApiErrors));
          }

          return false;
        }
        const accepted = (await response.json().catch(() => null)) as {
          delivery?: string;
        } | null;

        setDeliveryNotice(
          accepted?.delivery === "steered" || accepted?.delivery === "queued"
            ? accepted.delivery
            : null,
        );
        await navigateLatest();
        onMessageSettled?.();

        return true;
      } catch {
        setError(t("errorGeneric"));

        return false;
      } finally {
        setPendingAction(null);
      }
    },
    [
      messageBodyExtras,
      messageEndpoint,
      navigateLatest,
      onBeforeSend,
      onMessageSettled,
      resolvedMessageEndpoint,
      setError,
      t,
      tApiErrors,
    ],
  );

  const recover = useCallback(
    async (prompt: string): Promise<boolean> => {
      setPendingAction("send");
      setError(null);

      try {
        if (resolvedRecoverEndpoint === null) return false;

        const response = await fetch(resolvedRecoverEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt }),
        });

        if (!response.ok) {
          const errBody = await readApiErrorBody(response);
          const recoverKey = recoverErrorText(errBody);

          setError(
            recoverKey !== "errorGeneric"
              ? t(recoverKey)
              : apiErrorText(errBody, tApiErrors),
          );

          return false;
        }

        await navigateLatest();
        router.refresh();
        onMessageSettled?.();

        return true;
      } catch {
        setError(t("errorGeneric"));

        return false;
      } finally {
        setPendingAction(null);
      }
    },
    [
      navigateLatest,
      onMessageSettled,
      resolvedRecoverEndpoint,
      router,
      setError,
      t,
      tApiErrors,
    ],
  );

  const interrupt = useCallback(async (): Promise<boolean> => {
    setError(null);

    try {
      const response = await fetch(resolvedInterruptEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(messageBodyExtras ?? {}),
      });

      if (!response.ok) {
        const errBody = await readApiErrorBody(response);
        const interruptKey = errorText(errBody);

        setError(
          interruptKey !== "errorGeneric"
            ? t(interruptKey)
            : apiErrorText(errBody, tApiErrors),
        );

        return false;
      }

      return true;
    } catch {
      setError(t("errorGeneric"));

      return false;
    }
  }, [messageBodyExtras, resolvedInterruptEndpoint, setError, t, tApiErrors]);

  return {
    pendingAction,
    deliveryNotice: canSendWhileBusy(status) ? deliveryNotice : null,
    recoverEnabled: resolvedRecoverEndpoint !== null,
    sendMessage,
    recover,
    interrupt,
  };
}
