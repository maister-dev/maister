"use client";

import type { ReactElement } from "react";

import { useId } from "react";

import { ConfirmDialog } from "@/components/feedback/confirm-dialog";
import { Button } from "@/components/ui/button";

interface ConfirmDeleteDialogProps {
  body: string;
  busy: boolean;
  cancelLabel: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  error: string | null;
  testId: string;
  title: string;
  onClose: () => void;
  onConfirm: () => void;
}

export function ConfirmDeleteDialog({
  body,
  busy,
  cancelLabel,
  confirmLabel,
  confirmDisabled,
  error,
  testId,
  title,
  onClose,
  onConfirm,
}: ConfirmDeleteDialogProps): ReactElement {
  const titleId = useId();

  return (
    <ConfirmDialog
      body={body}
      busy={busy}
      cancelLabel={cancelLabel}
      testId={testId}
      title={title}
      titleId={titleId}
      onClose={onClose}
    >
      {error ? (
        <p className="m-0 text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button disabled={busy} type="button" onClick={onClose}>
          {cancelLabel}
        </Button>
        <Button
          disabled={busy || confirmDisabled}
          type="button"
          variant="danger"
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </ConfirmDialog>
  );
}
