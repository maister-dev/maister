"use client";

import type { PopoverRecipeProps } from "@/components/ui/primitives";
import type { PopoverContentProps } from "@heroui/react";
import type { ReactElement, ReactNode } from "react";

import { Popover } from "@heroui/react";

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

  return (
    <Popover isOpen={isOpen} onOpenChange={onOpenChange}>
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
