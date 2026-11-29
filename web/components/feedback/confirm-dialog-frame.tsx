"use client";

import type { ReactElement, ReactNode, RefObject } from "react";

import { ModalSurface } from "@/components/ui/modal";

export interface ConfirmDialogFrameProps {
  body: string;
  busy: boolean;
  cancelLabel: string;
  children?: ReactNode;
  dialogRef?: RefObject<HTMLDivElement | null>;
  testId: string;
  title: string;
  titleId: string;
  onClose: () => void;
}

export function ConfirmDialogFrame({
  body,
  busy,
  cancelLabel,
  children,
  testId,
  title,
  titleId,
  onClose,
}: ConfirmDialogFrameProps): ReactElement {
  return (
    <ModalSurface
      isOpen
      bodyClassName="flex flex-col gap-4 overflow-y-auto overscroll-contain px-5 py-5"
      busy={busy}
      closeLabel={cancelLabel}
      dialogClassName="max-h-[88vh] max-w-[460px] overflow-hidden"
      testId={testId}
      title={title}
      titleId={titleId}
      onClose={onClose}
    >
      <p className="m-0 text-[13px] leading-[1.5] text-body">{body}</p>
      {children}
    </ModalSurface>
  );
}
