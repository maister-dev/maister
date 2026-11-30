import type { ChipRecipeProps } from "@/components/ui/primitives";
import type { MouseEventHandler, ReactElement, ReactNode } from "react";

import Link from "next/link";

import { chipRecipe } from "@/components/ui/primitives";

export type StatusChipTone = NonNullable<ChipRecipeProps["tone"]>;
export type StatusChipShape = NonNullable<ChipRecipeProps["shape"]>;
export type StatusChipSize = NonNullable<ChipRecipeProps["size"]>;
export type StatusChipCasing = NonNullable<ChipRecipeProps["casing"]>;

export interface StatusChipProps {
  children?: ReactNode;
  tone?: StatusChipTone;
  shape?: StatusChipShape;
  size?: StatusChipSize;
  casing?: StatusChipCasing;
  href?: string;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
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
  casing = "upper",
  children,
  className,
  "data-testid": testId,
  href,
  onClick,
  shape = "pill",
  size = "sm",
  title,
  tone = "neutral",
}: StatusChipProps): ReactElement {
  const interactive = href !== undefined;
  const resolvedClassName = statusChipClass({
    casing,
    className: interactive
      ? className
        ? `no-underline ${className}`
        : "no-underline"
      : className,
    interactive,
    shape,
    size,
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
        onClick={onClick}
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
