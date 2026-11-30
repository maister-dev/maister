"use client";

import type { MouseEvent, ReactElement, ReactNode } from "react";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { PopoverSurface } from "@/components/ui/popover-surface";

interface CollapsedRailFlyoutProps {
  icon: ReactElement;
  label: string;
  children?: ReactNode;
}

export function CollapsedRailFlyout({
  children,
  icon,
  label,
}: CollapsedRailFlyoutProps): ReactElement {
  const [open, setOpen] = useState(false);

  function closeOnNavigation(event: MouseEvent<HTMLDivElement>): void {
    if (
      event.target instanceof Element &&
      event.target.closest("a[href]") &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    ) {
      setOpen(false);
    }
  }

  return (
    <PopoverSurface
      ariaLabel={label}
      className="w-[340px] max-w-[calc(100vw-4rem)]"
      isOpen={open}
      layer="rail"
      placement="right top"
      trigger={
        <Button
          isIconOnly
          aria-label={label}
          className="relative"
          title={label}
        >
          {icon}
        </Button>
      }
      onOpenChange={setOpen}
    >
      <div
        className="max-h-[min(520px,calc(100dvh-96px))] overflow-y-auto p-3"
        onClickCapture={closeOnNavigation}
      >
        <div className="mb-2 border-b border-line pb-2 font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
          {label}
        </div>
        {children}
      </div>
    </PopoverSurface>
  );
}
