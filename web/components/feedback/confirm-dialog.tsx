"use client";

import type { ConfirmDialogFrameProps } from "@/components/feedback/confirm-dialog-frame";
import type { ReactElement } from "react";

import { ConfirmDialogFrame } from "@/components/feedback/confirm-dialog-frame";

export type ConfirmDialogProps = ConfirmDialogFrameProps;

export function ConfirmDialog({
  busy,
  onClose,
  ...props
}: ConfirmDialogProps): ReactElement {
  return <ConfirmDialogFrame {...props} busy={busy} onClose={onClose} />;
}
