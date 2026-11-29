"use client";

import type { ButtonSize } from "@/components/ui/button";
import type { ReactElement } from "react";

import { XMarkIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { buttonRecipe } from "@/components/ui/primitives";

export interface ClearFiltersButtonProps {
  active: boolean;
  onClear?: () => void;
  href?: string;
  label?: string;
  size?: ButtonSize;
  disabled?: boolean;
  className?: string;
  testId?: string;
}

export function ClearFiltersButton({
  active,
  className,
  disabled,
  href,
  label,
  onClear,
  size = "sm",
  testId,
}: ClearFiltersButtonProps): ReactElement | null {
  const t = useTranslations("common");

  if (!active) return null;

  const text = label ?? t("clearFilters");
  const icon = (
    <XMarkIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
  );

  if (href !== undefined) {
    return (
      <Link
        className={buttonRecipe({
          className: className ? `no-underline ${className}` : "no-underline",
          size,
          variant: "secondary",
        })}
        data-testid={testId}
        href={href}
      >
        {icon}
        {text}
      </Link>
    );
  }

  return (
    <Button
      className={className}
      data-testid={testId}
      isDisabled={disabled}
      size={size}
      variant="secondary"
      onClick={onClear}
    >
      {icon}
      {text}
    </Button>
  );
}
