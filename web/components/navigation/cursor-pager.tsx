import type { ReactElement } from "react";

import {
  ChevronDoubleLeftIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
} from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { buttonRecipe } from "@/components/ui/primitives";

export interface CursorPagerLabels {
  ariaLabel: string;
  first?: string;
  previous?: string;
  next?: string;
  pageExpired?: string;
}

export interface CursorPagerProps {
  firstHref?: string;
  prevHref?: string;
  nextHref?: string;
  onFirst?: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  disabled?: boolean;
  firstDisabled?: boolean;
  prevDisabled?: boolean;
  nextDisabled?: boolean;
  compact?: boolean;
  pageExpired?: boolean;
  labels: CursorPagerLabels;
  surface?: "inline" | "panel";
  className?: string;
}

const CONTROL_CLASS = buttonRecipe({
  className: "font-mono text-[11px] no-underline text-ink-2 hover:text-ink",
  size: "md",
  variant: "secondary",
});

function PagerAction({
  compact,
  disabled = false,
  href,
  iconPosition,
  label,
  onClick,
}: {
  compact: boolean;
  disabled?: boolean;
  href?: string;
  iconPosition?: "first" | "left" | "right";
  label: string;
  onClick?: () => void;
}): ReactElement {
  const content = (
    <>
      {iconPosition === "first" ? (
        <ChevronDoubleLeftIcon
          aria-hidden="true"
          className={compact ? "h-4 w-4" : "h-3.5 w-3.5 shrink-0"}
        />
      ) : null}
      {iconPosition === "left" ? (
        <ChevronLeftIcon
          aria-hidden="true"
          className={compact ? "h-4 w-4" : "h-3.5 w-3.5 shrink-0"}
        />
      ) : null}
      {compact ? null : label}
      {iconPosition === "right" ? (
        <ChevronRightIcon
          aria-hidden="true"
          className={compact ? "h-4 w-4" : "h-3.5 w-3.5 shrink-0"}
        />
      ) : null}
    </>
  );

  if (href !== undefined) {
    if (disabled) {
      return (
        <span
          aria-disabled="true"
          aria-label={compact ? label : undefined}
          className={clsx(CONTROL_CLASS, "pointer-events-none opacity-50")}
        >
          {content}
        </span>
      );
    }

    // Next can append the fragment twice when returning to an anchored route
    // stored in its hydrated navigation cache.
    const LinkComponent = href.includes("#") ? "a" : Link;

    return (
      <LinkComponent
        aria-label={compact ? label : undefined}
        className={CONTROL_CLASS}
        href={href}
      >
        {content}
      </LinkComponent>
    );
  }

  if (compact) {
    return (
      <span title={label}>
        <Button
          isIconOnly
          aria-label={label}
          isDisabled={disabled}
          size="sm"
          variant="ghost"
          onClick={onClick}
        >
          {content}
        </Button>
      </span>
    );
  }

  return (
    <button
      className={CONTROL_CLASS}
      disabled={disabled}
      type="button"
      onClick={onClick}
    >
      {content}
    </button>
  );
}

export function CursorPager({
  className,
  compact = false,
  disabled = false,
  firstHref,
  firstDisabled = false,
  labels,
  nextHref,
  nextDisabled = false,
  onFirst,
  onNext,
  onPrev,
  pageExpired = false,
  prevHref,
  prevDisabled = false,
  surface = "inline",
}: CursorPagerProps): ReactElement | null {
  const hasFirst = Boolean(
    (firstHref !== undefined || onFirst) && labels.first,
  );
  const hasPrev = Boolean(
    (prevHref !== undefined || onPrev) && labels.previous,
  );
  const hasNext = Boolean((nextHref !== undefined || onNext) && labels.next);
  const hasNav = hasFirst || hasPrev || hasNext;

  if (pageExpired) {
    return (
      <div
        className={clsx(
          "flex flex-wrap items-center justify-between gap-3 rounded-[10px] border border-line bg-paper px-4 py-3 text-sm text-mute",
          className,
        )}
      >
        {labels.pageExpired ? (
          <p className="m-0 text-sm text-mute" role="status">
            {labels.pageExpired}
          </p>
        ) : null}
        {hasFirst ? (
          <PagerAction
            compact={compact}
            disabled={disabled || firstDisabled}
            href={firstHref}
            iconPosition="first"
            label={labels.first!}
            onClick={onFirst}
          />
        ) : null}
      </div>
    );
  }

  if (!hasNav) return null;

  return (
    <nav
      aria-label={labels.ariaLabel}
      className={clsx(
        "flex flex-wrap items-center",
        compact ? "justify-end gap-1" : "justify-between gap-3",
        surface === "panel" && "border-t border-line px-5 py-3",
        className,
      )}
    >
      <div
        className={clsx(
          "flex flex-wrap items-center",
          compact ? "gap-1" : "gap-2",
        )}
      >
        {hasFirst ? (
          <PagerAction
            compact={compact}
            disabled={disabled || firstDisabled}
            href={firstHref}
            iconPosition="first"
            label={labels.first!}
            onClick={onFirst}
          />
        ) : null}
        {hasPrev ? (
          <PagerAction
            compact={compact}
            disabled={disabled || prevDisabled}
            href={prevHref}
            iconPosition="left"
            label={labels.previous!}
            onClick={onPrev}
          />
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {hasNext ? (
          <PagerAction
            compact={compact}
            disabled={disabled || nextDisabled}
            href={nextHref}
            iconPosition="right"
            label={labels.next!}
            onClick={onNext}
          />
        ) : null}
      </div>
    </nav>
  );
}
