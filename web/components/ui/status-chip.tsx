import type { ChipRecipeProps } from "@/components/ui/primitives";
import type { ReactElement, ReactNode } from "react";

import Link from "next/link";

import { chipRecipe } from "@/components/ui/primitives";

export type StatusChipTone = NonNullable<ChipRecipeProps["tone"]>;
export type StatusChipShape = NonNullable<ChipRecipeProps["shape"]>;

export interface StatusChipProps {
  children?: ReactNode;
  tone?: StatusChipTone;
  shape?: StatusChipShape;
  href?: string;
  title?: string;
  className?: string;
  "aria-label"?: string;
  "data-testid"?: string;
}

export function statusChipClass(
  options?: ChipRecipeProps & { className?: string },
): string {
  return chipRecipe(options);
}

export function StatusChip({
  "aria-label": ariaLabel,
  children,
  className,
  "data-testid": testId,
  href,
  shape = "pill",
  title,
  tone = "neutral",
}: StatusChipProps): ReactElement {
  const interactive = href !== undefined;
  const resolvedClassName = statusChipClass({
    className: interactive
      ? className
        ? `no-underline ${className}`
        : "no-underline"
      : className,
    interactive,
    shape,
    tone,
  });

  if (href !== undefined) {
    return (
      <Link
        aria-label={ariaLabel}
        className={resolvedClassName}
        data-testid={testId}
        href={href}
        title={title}
      >
        {children}
      </Link>
    );
  }

  return (
    <span
      aria-label={ariaLabel}
      className={resolvedClassName}
      data-testid={testId}
      title={title}
    >
      {children}
    </span>
  );
}
