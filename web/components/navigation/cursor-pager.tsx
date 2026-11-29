import type { ReactElement } from "react";

import { ChevronLeftIcon, ChevronRightIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import Link from "next/link";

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
  href,
  iconPosition,
  label,
  onClick,
}: {
  href?: string;
  iconPosition?: "left" | "right";
  label: string;
  onClick?: () => void;
}): ReactElement {
  const content = (
    <>
      {iconPosition === "left" ? (
        <ChevronLeftIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      ) : null}
      {label}
      {iconPosition === "right" ? (
        <ChevronRightIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
      ) : null}
    </>
  );

  if (href !== undefined) {
    return (
      <Link className={CONTROL_CLASS} href={href}>
        {content}
      </Link>
    );
  }

  return (
    <button className={CONTROL_CLASS} type="button" onClick={onClick}>
      {content}
    </button>
  );
}

export function CursorPager({
  className,
  firstHref,
  labels,
  nextHref,
  onFirst,
  onNext,
  onPrev,
  pageExpired = false,
  prevHref,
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
        <p className="m-0 text-sm text-mute" role="status">
          {labels.pageExpired}
        </p>
        {hasFirst ? (
          <PagerAction
            href={firstHref}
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
        "flex flex-wrap items-center justify-between gap-3",
        surface === "panel" &&
          "rounded-[10px] border border-line bg-paper px-4 py-3",
        className,
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        {hasFirst ? (
          <PagerAction
            href={firstHref}
            label={labels.first!}
            onClick={onFirst}
          />
        ) : null}
        {hasPrev ? (
          <PagerAction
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
