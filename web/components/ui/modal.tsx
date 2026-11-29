"use client";

import type { ModalRecipeProps } from "@/components/ui/primitives";
import type { ReactElement, ReactNode } from "react";

import { XMarkIcon } from "@heroicons/react/24/outline";
import { Modal } from "@heroui/react";
import { useEffect, useState } from "react";

import { modalRecipe } from "@/components/ui/primitives";
import { useLatestRef } from "@/lib/use-latest-ref";

function readActiveElement(): HTMLElement | null {
  return typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
}

export type ModalPlacement = NonNullable<ModalRecipeProps["placement"]>;

export interface ModalSurfaceProps {
  isOpen: boolean;
  onClose: () => void;
  closeLabel: string;
  title?: ReactNode;
  titleId?: string;
  subtitle?: ReactNode;
  ariaLabel?: string;
  busy?: boolean;
  placement?: ModalPlacement;
  disableTransform?: boolean;
  testId?: string;
  backdropTestId?: string;
  backdropClassName?: string;
  dialogClassName?: string;
  headerClassName?: string;
  bodyClassName?: string;
  footer?: ReactNode;
  children?: ReactNode;
}

export function ModalSurface({
  ariaLabel,
  backdropClassName,
  backdropTestId,
  bodyClassName,
  busy = false,
  children,
  closeLabel,
  dialogClassName,
  disableTransform = false,
  footer,
  headerClassName,
  isOpen,
  onClose,
  placement = "center",
  subtitle,
  testId,
  title,
  titleId,
}: ModalSurfaceProps): ReactElement | null {
  const onCloseRef = useLatestRef(onClose);
  const busyRef = useLatestRef(busy);
  const [wasOpen, setWasOpen] = useState(isOpen);
  const [opener, setOpener] = useState<HTMLElement | null>(() =>
    isOpen ? readActiveElement() : null,
  );

  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    if (isOpen) {
      setOpener(readActiveElement());
    }
  }

  useEffect(() => {
    if (!isOpen) return;

    function onDocumentKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      if (event.target !== document) return;
      if (busyRef.current) {
        event.preventDefault();
        event.stopPropagation();

        return;
      }
      event.preventDefault();
      onCloseRef.current();
    }

    document.addEventListener("keydown", onDocumentKeyDown);

    return () => {
      document.removeEventListener("keydown", onDocumentKeyDown);
      if (
        opener &&
        opener.isConnected &&
        (!document.activeElement ||
          document.activeElement === document.body ||
          !document.activeElement.isConnected)
      ) {
        opener.focus();
      }
    };
  }, [busyRef, isOpen, onCloseRef, opener]);

  const slots = modalRecipe({ disableTransform, placement });
  const herouiPlacement = placement === "top" ? "top" : "center";

  function handleOpenChange(nextOpen: boolean): void {
    if (!nextOpen && !busy) {
      onClose();
    }
  }

  return (
    <Modal.Backdrop
      className={slots.backdrop({ className: backdropClassName })}
      data-testid={backdropTestId}
      isDismissable={!busy}
      isKeyboardDismissDisabled={busy}
      isOpen={isOpen}
      variant="opaque"
      onOpenChange={handleOpenChange}
    >
      <Modal.Container
        className={slots.container()}
        placement={herouiPlacement}
        size="md"
      >
        <Modal.Dialog
          aria-label={titleId ? undefined : ariaLabel}
          aria-labelledby={titleId}
          className={slots.dialog({ className: dialogClassName })}
          render={(props) => (
            <section
              {...props}
              aria-label={titleId ? undefined : ariaLabel}
              aria-labelledby={titleId}
              aria-modal="true"
              data-testid={testId}
              role="dialog"
            />
          )}
        >
          {title !== undefined ? (
            <Modal.Header
              className={slots.header({ className: headerClassName })}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <Modal.Heading className={slots.heading()} id={titleId}>
                  {title}
                </Modal.Heading>
                {subtitle ? (
                  <p className="m-0 truncate text-[11.5px] text-mute">
                    {subtitle}
                  </p>
                ) : null}
              </div>
              <Modal.CloseTrigger
                aria-label={closeLabel}
                className={slots.close()}
                isDisabled={busy}
              >
                <XMarkIcon aria-hidden="true" className="h-4 w-4" />
              </Modal.CloseTrigger>
            </Modal.Header>
          ) : null}
          <Modal.Body className={slots.body({ className: bodyClassName })}>
            {children}
          </Modal.Body>
          {footer ? (
            <Modal.Footer className={slots.footer()}>{footer}</Modal.Footer>
          ) : null}
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
