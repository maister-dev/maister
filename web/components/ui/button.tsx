"use client";

import type { ButtonRecipeProps } from "@/components/ui/primitives";
import type { ButtonRootProps } from "@heroui/react";
import type { AriaRole, ReactElement } from "react";

import { Button as HeroUIButton } from "@heroui/react";

import { buttonRecipe } from "@/components/ui/primitives";

export type ButtonVariant = NonNullable<ButtonRecipeProps["variant"]>;
export type ButtonSize = NonNullable<ButtonRecipeProps["size"]>;

type ButtonClickEvent = Parameters<NonNullable<ButtonRootProps["onClick"]>>[0];

export type ButtonProps = Omit<
  ButtonRootProps,
  "className" | "fullWidth" | "isIconOnly" | "size" | "variant"
> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  isIconOnly?: boolean;
  fullWidth?: boolean;
  disabled?: boolean;
  title?: string;
  role?: AriaRole;
  className?: string;
};

export function Button({
  children,
  className,
  disabled,
  fullWidth = false,
  isDisabled,
  isIconOnly = false,
  isPending,
  onClick,
  render,
  role,
  size = "md",
  title,
  type = "button",
  variant = "secondary",
  ...rest
}: ButtonProps): ReactElement {
  const effectiveDisabled = Boolean(isDisabled || disabled);
  const handleClick = onClick
    ? (event: ButtonClickEvent) => {
        if (effectiveDisabled || isPending) {
          event.preventDefault();

          return;
        }
        onClick(event);
      }
    : undefined;

  const resolvedRender: ButtonRootProps["render"] =
    title === undefined && role === undefined
      ? render
      : render
        ? (props, state) =>
            render(
              {
                ...props,
                ...(title === undefined ? {} : { title }),
                ...(role === undefined ? {} : { role }),
              },
              state,
            )
        : (props) => <button {...props} role={role} title={title} />;

  return (
    <HeroUIButton
      {...rest}
      className={buttonRecipe({
        className,
        fullWidth,
        isIconOnly,
        size,
        variant,
      })}
      fullWidth={fullWidth}
      isDisabled={effectiveDisabled}
      isIconOnly={isIconOnly}
      isPending={isPending}
      render={resolvedRender}
      size={size}
      type={type}
      variant={variant}
      onClick={handleClick}
    >
      {children}
    </HeroUIButton>
  );
}
