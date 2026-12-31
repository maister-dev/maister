"use client";

import type { ReactElement, ReactNode } from "react";

import clsx from "clsx";
import { useTranslations } from "next-intl";

import { ClearFiltersButton } from "@/components/filters/clear-filters-button";

export interface FilterBarProps {
  children?: ReactNode;
  ariaLabel?: string;
  isPending?: boolean;
  pendingLabel?: string;
  hasActiveFilters?: boolean;
  onClear?: () => void;
  clearHref?: string;
  clearLabel?: string;
  trailing?: ReactNode;
  className?: string;
  testId?: string;
}

export function FilterBar({
  ariaLabel,
  children,
  className,
  clearHref,
  clearLabel,
  hasActiveFilters = false,
  isPending = false,
  onClear,
  pendingLabel,
  testId,
  trailing,
}: FilterBarProps): ReactElement {
  const t = useTranslations("common");
  const showTrailing = hasActiveFilters || Boolean(trailing);

  return (
    <section
      aria-busy={isPending}
      aria-label={ariaLabel}
      className={clsx(
        "flex flex-wrap items-end gap-3 rounded-[14px] border border-line bg-paper px-4 py-3 shadow-[var(--shadow-sm)]",
        className,
      )}
      data-testid={testId}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-end gap-3">
        {children}
      </div>
      {showTrailing ? (
        <div className="flex shrink-0 items-center gap-2">
          <ClearFiltersButton
            active={hasActiveFilters}
            href={clearHref}
            isDisabled={isPending}
            label={clearLabel}
            size="sm"
            onClear={onClear}
          />
          {trailing}
        </div>
      ) : null}
      <p
        aria-live="polite"
        className={isPending ? "m-0 self-center text-xs text-amber" : "sr-only"}
        role="status"
      >
        {isPending ? (pendingLabel ?? t("filtering")) : ""}
      </p>
    </section>
  );
}
