"use client";

import type { ConfirmDialogFrameProps } from "@/components/feedback/confirm-dialog-frame";
import type { ReactElement } from "react";

import { ConfirmDialogFrame } from "@/components/feedback/confirm-dialog-frame";

export interface ConfirmDialogProps extends Omit<
  ConfirmDialogFrameProps,
  "dialogRef" | "onClose"
> {
  onClose: () => void;
}

export function ConfirmDialog({
  busy,
  onClose,
  ...props
}: ConfirmDialogProps): ReactElement | null {
  if (typeof document === "undefined") return null;

  function requestClose(): void {
    if (!busy) onClose();
  }

  return <ConfirmDialogFrame {...props} busy={busy} onClose={requestClose} />;
}
