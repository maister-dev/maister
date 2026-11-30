"use client";

import type { ModalRecipeProps } from "@/components/ui/primitives";
import type { ReactElement, ReactNode } from "react";

import { XMarkIcon } from "@heroicons/react/24/outline";
import { Modal } from "@heroui/react";
import { useEffect, useId, useRef, useState } from "react";

import { MODAL_SURFACE_OPEN_EVENT } from "@/components/ui/overlay-events";
import { modalRecipe } from "@/components/ui/primitives";
import { useLatestRef } from "@/lib/use-latest-ref";

// Open modals keyed by instance, valued by the order in which they OPENED.
// The order is taken during render, not in effects: React runs child effects
// before parent effects, so an effect-ordered stack would rank a parent that
// mounts together with a nested child (e.g. a busy confirm) as topmost.
const openModals = new Map<string, number>();
let modalSequence = 0;

function nextModalSequence(): number {
  modalSequence += 1;

  return modalSequence;
}

function isTopmostModal(instanceId: string): boolean {
  const mine = openModals.get(instanceId);

  if (mine === undefined) return false;
  for (const sequence of openModals.values()) {
    if (sequence > mine) return false;
  }

  return true;
}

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
  closeLabel?: string;
  autoFocusClose?: boolean;
  title?: ReactNode;
  titleId?: string;
  subtitle?: ReactNode;
  ariaLabel?: string;
  busy?: boolean;
  placement?: ModalPlacement;
  size?: NonNullable<ModalRecipeProps["size"]>;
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
  autoFocusClose,
  backdropClassName,
  backdropTestId,
  bodyClassName,
  busy = false,
  children,
  closeLabel = "Close",
  dialogClassName,
  disableTransform = false,
  footer,
  headerClassName,
  isOpen,
  onClose,
  placement = "center",
  size,
  subtitle,
  testId,
  title,
  titleId,
}: ModalSurfaceProps): ReactElement | null {
  const instanceId = useId();
  const fallbackTitleId = useId();
  const resolvedTitleId =
    title !== undefined ? (titleId ?? fallbackTitleId) : titleId;
  const onCloseRef = useLatestRef(onClose);
  const busyRef = useLatestRef(busy);
  const dialogRef = useRef<HTMLElement | null>(null);
  const [wasOpen, setWasOpen] = useState(isOpen);
  const [openSequence, setOpenSequence] = useState(() =>
    isOpen ? nextModalSequence() : 0,
  );
  const [opener, setOpener] = useState<HTMLElement | null>(() =>
    isOpen ? readActiveElement() : null,
  );

  if (isOpen !== wasOpen) {
    setWasOpen(isOpen);
    setOpenSequence(isOpen ? nextModalSequence() : 0);
    setOpener(isOpen ? readActiveElement() : null);
  }

  useEffect(() => {
    if (!isOpen) return;

    openModals.set(instanceId, openSequence);
    document.dispatchEvent(new Event(MODAL_SURFACE_OPEN_EVENT));

    function onDocumentKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // A disabled focused action can send focus to the dialog or document.
      if (
        event.target !== document &&
        event.target !== document.body &&
        event.target !== document.documentElement &&
        event.target !== dialogRef.current
      ) {
        return;
      }
      if (!isTopmostModal(instanceId)) return;

      event.preventDefault();
      event.stopPropagation();
      if (!busyRef.current) onCloseRef.current();
    }

    document.addEventListener("keydown", onDocumentKeyDown, true);

    return () => {
      document.removeEventListener("keydown", onDocumentKeyDown, true);
      openModals.delete(instanceId);

      const active = document.activeElement;
      const focusLostOrInside =
        !active ||
        active === document.body ||
        !active.isConnected ||
        Boolean(dialogRef.current?.contains(active));

      if (opener && opener.isConnected && focusLostOrInside) {
        opener.focus();
      }
    };
  }, [busyRef, instanceId, isOpen, onCloseRef, openSequence, opener]);

  const slots = modalRecipe({
    disableTransform,
    placement,
    size: placement === "left-drawer" ? undefined : size,
  });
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
          aria-label={resolvedTitleId ? undefined : ariaLabel}
          aria-labelledby={resolvedTitleId}
          className={slots.dialog({ className: dialogClassName })}
          render={(props) => {
            const labelledBy = resolvedTitleId ?? props["aria-labelledby"];

            return (
              // eslint-disable-next-line jsx-a11y-x/no-noninteractive-element-interactions -- Escape must stay within the active dialog.
              <section
                {...props}
                ref={(node) => {
                  dialogRef.current = node;
                  if (typeof props.ref === "function") {
                    props.ref(node);
                  } else if (props.ref && "current" in props.ref) {
                    (props.ref as { current: HTMLElement | null }).current =
                      node;
                  }
                }}
                aria-busy={busy || undefined}
                aria-label={labelledBy ? undefined : ariaLabel}
                aria-labelledby={labelledBy}
                aria-modal="true"
                data-testid={testId}
                role="dialog"
                onKeyDown={(event) => {
                  props.onKeyDown?.(event);
                  // React Aria lets Escape bubble when keyboard dismissal is disabled.
                  if (
                    event.key === "Escape" &&
                    busy &&
                    isTopmostModal(instanceId)
                  ) {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
              />
            );
          }}
        >
          {title !== undefined ? (
            <Modal.Header
              className={slots.header({ className: headerClassName })}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <Modal.Heading className={slots.heading()} id={resolvedTitleId}>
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
                // eslint-disable-next-line jsx-a11y-x/no-autofocus -- The caller opts in when opening a dialog with no primary input.
                autoFocus={autoFocusClose}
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
