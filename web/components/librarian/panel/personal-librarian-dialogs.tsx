"use client";

import type { PersonalMemoryForgetTarget } from "@/components/brain/injected-memory-disclosure";
import type { ClearPreviewData } from "@/components/librarian/panel/librarian-panel-helpers";
import type { ReactElement } from "react";

import { useTranslations } from "next-intl";

import { PersonalMemoryForgetDialog } from "@/components/brain/injected-memory-disclosure";
import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { LibrarianMemoryDialog } from "@/components/librarian/librarian-memory-dialog";
import { Button } from "@/components/ui/button";

export function PersonalLibrarianDialogs({
  open,
  resetConfirmOpen,
  resetBusy,
  onCloseReset,
  onConfirmReset,
  clearPreview,
  clearBusy,
  onCloseClear,
  onConfirmClear,
  forgetTarget,
  onCloseForget,
  onCurated,
  memoryOpen,
  onCloseMemory,
}: {
  open: boolean;
  resetConfirmOpen: boolean;
  resetBusy: boolean;
  onCloseReset: () => void;
  onConfirmReset: () => void;
  clearPreview: ClearPreviewData | null;
  clearBusy: boolean;
  onCloseClear: () => void;
  onConfirmClear: () => void;
  forgetTarget: PersonalMemoryForgetTarget | null;
  onCloseForget: () => void;
  onCurated: () => void;
  memoryOpen: boolean;
  onCloseMemory: () => void;
}): ReactElement {
  const t = useTranslations("librarian");

  return (
    <>
      {resetConfirmOpen ? (
        <ConfirmDialog
          body={t("resetConfirmBody")}
          busy={resetBusy}
          cancelLabel={t("cancel")}
          testId="librarian-reset-confirm"
          title={t("resetContext")}
          titleId="librarian-reset-confirm-title"
          onClose={onCloseReset}
        >
          <div className="flex justify-end gap-2">
            <Button
              disabled={resetBusy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onCloseReset}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="librarian-reset-confirm-accept"
              disabled={resetBusy}
              size="sm"
              type="button"
              variant="primary"
              onClick={onConfirmReset}
            >
              {resetBusy ? t("resetting") : t("resetContext")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
      {clearPreview ? (
        <ConfirmDialog
          body={`${t("clearPreview", {
            messages: clearPreview.messages,
            summaries: clearPreview.summaries,
            snapshots: clearPreview.snapshots,
            cards: clearPreview.cards,
            links: clearPreview.linksUnavailable,
          })} ${t("clearKeeps", { operations: clearPreview.operationsKept })}`}
          busy={clearBusy}
          cancelLabel={t("cancel")}
          testId="librarian-clear-preview"
          title={t("clearHistory")}
          titleId="librarian-clear-confirm-title"
          onClose={onCloseClear}
        >
          <div className="flex justify-end gap-2">
            <Button
              disabled={clearBusy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onCloseClear}
            >
              {t("cancel")}
            </Button>
            <Button
              data-testid="librarian-clear-confirm"
              disabled={clearBusy}
              size="sm"
              type="button"
              variant="secondary"
              onClick={onConfirmClear}
            >
              {clearBusy ? t("clearingHistory") : t("clearConfirm")}
            </Button>
          </div>
        </ConfirmDialog>
      ) : null}
      {open && forgetTarget ? (
        <PersonalMemoryForgetDialog
          target={forgetTarget}
          onClose={onCloseForget}
          onCurated={onCurated}
        />
      ) : null}
      <LibrarianMemoryDialog open={memoryOpen} onClose={onCloseMemory} />
    </>
  );
}
