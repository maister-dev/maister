"use client";

import type { ReactElement, ReactNode } from "react";

import { ArrowRightIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { PopoverSurface } from "@/components/ui/popover-surface";

interface RunnerReadinessPopoverProps {
  adapter: string;
  ariaLabel: string;
  children?: ReactNode;
  configureLabel?: string;
  isReady: boolean;
  title: string;
}

export function RunnerReadinessPopover({
  adapter,
  ariaLabel,
  children,
  configureLabel,
  isReady,
  title,
}: RunnerReadinessPopoverProps): ReactElement {
  const [open, setOpen] = useState(false);

  return (
    <PopoverSurface
      ariaLabel={ariaLabel}
      className="w-[220px] p-2.5"
      isOpen={open}
      layer="rail"
      placement="top start"
      trigger={
        <Button
          aria-label={ariaLabel}
          className="rounded-full px-2 font-mono text-[10.5px]"
          size="sm"
          title={title}
        >
          <span
            aria-hidden
            className={
              isReady
                ? "h-[5px] w-[5px] rounded-full bg-good"
                : "h-[5px] w-[5px] rounded-full bg-attention"
            }
          />
          {adapter}
        </Button>
      }
      onOpenChange={setOpen}
    >
      {children}
      {configureLabel ? (
        <Link
          className="mt-1.5 flex items-center gap-1 border-t border-line pt-1.5 font-mono text-[9.5px] font-semibold text-accent-4 hover:underline"
          href="/settings"
          prefetch={false}
          onNavigate={() => setOpen(false)}
        >
          {configureLabel}
          <ArrowRightIcon aria-hidden className="h-3 w-3" />
        </Link>
      ) : null}
    </PopoverSurface>
  );
}
