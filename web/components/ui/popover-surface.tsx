"use client";

import type { PopoverRecipeProps } from "@/components/ui/primitives";
import type { PopoverContentProps } from "@heroui/react";
import type { ReactElement, ReactNode } from "react";

import { Popover } from "@heroui/react";
import { useEffect, useState } from "react";

import { MODAL_SURFACE_OPEN_EVENT } from "@/components/ui/overlay-events";
import { useLatestRef } from "@/lib/use-latest-ref";
import { popoverRecipe } from "@/components/ui/primitives";

interface PopoverSurfaceProps {
  ariaLabel: string;
  children?: ReactNode;
  trigger: ReactElement;
  layer: NonNullable<PopoverRecipeProps["layer"]>;
  placement?: PopoverContentProps["placement"];
  className?: string;
  isOpen?: boolean;
  onOpenChange?: (isOpen: boolean) => void;
}

export function PopoverSurface({
  ariaLabel,
  children,
  className,
  isOpen,
  layer,
  onOpenChange,
  placement,
  trigger,
}: PopoverSurfaceProps): ReactElement {
  const slots = popoverRecipe({ layer });
  const [internalOpen, setInternalOpen] = useState(false);
  const open = isOpen ?? internalOpen;

  function handleOpenChange(nextOpen: boolean): void {
    if (isOpen === undefined) setInternalOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }

  const changeRef = useLatestRef(handleOpenChange);

  useEffect(() => {
    if (!open) return;

    const dismiss = () => changeRef.current(false);

    document.addEventListener(MODAL_SURFACE_OPEN_EVENT, dismiss);

    return () =>
      document.removeEventListener(MODAL_SURFACE_OPEN_EVENT, dismiss);
  }, [changeRef, open]);

  return (
    <Popover isOpen={open} onOpenChange={handleOpenChange}>
      {trigger}
      <Popover.Content
        className={slots.content({ className })}
        offset={6}
        placement={placement}
      >
        <Popover.Dialog aria-label={ariaLabel} className={slots.dialog()}>
          {children}
        </Popover.Dialog>
      </Popover.Content>
    </Popover>
  );
}
