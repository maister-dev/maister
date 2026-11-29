"use client";

import type { ReactElement } from "react";

import { MoonIcon, SunIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";

import { useIsClient } from "@/lib/use-is-client";
import { useTheme } from "@/lib/theme";
import { Button } from "@/components/ui/button";
import { buttonRecipe } from "@/components/ui/primitives";

export interface ThemeSwitchProps {
  className?: string;
}

export type ThemeMode = "dark" | "light";

export function ThemeModeIcon({ theme }: { theme: ThemeMode }): ReactElement {
  const Icon = theme === "light" ? SunIcon : MoonIcon;

  return (
    <Icon
      aria-hidden="true"
      className="h-[13px] w-[13px] shrink-0"
      data-testid={theme === "light" ? "theme-icon-light" : "theme-icon-dark"}
    />
  );
}

export function ThemeSwitch({ className }: ThemeSwitchProps): ReactElement {
  const isMounted = useIsClient();
  const { resolvedTheme, setTheme } = useTheme();

  const controlClass = "shrink-0 px-2.5 font-mono text-[11px] text-mute";
  const isLight = resolvedTheme === "light";

  if (!isMounted) {
    // Reserves what the mounted button occupies at each breakpoint by laying
    // out the same box, invisibly — icon-only below `lg`, icon + word above.
    // "Light" is the wider word, so hydration can only narrow the header, never
    // push it past the viewport: a fixed 68px was Dark's width, and Light grew
    // the header 8px at mount.
    return (
      <div
        aria-hidden
        className={buttonRecipe({
          className: clsx(controlClass, "invisible", className),
          size: "md",
        })}
      >
        <span className="h-[13px] w-[13px] shrink-0" />
        <span className="hidden lg:inline">Light</span>
      </div>
    );
  }

  const handleToggle = () => {
    setTheme(isLight ? "dark" : "light");
  };

  return (
    <Button
      aria-label={`Switch to ${isLight ? "dark" : "light"} mode`}
      aria-pressed={!isLight}
      className={clsx(
        controlClass,
        "aria-pressed:border-ink aria-pressed:bg-ink aria-pressed:text-paper",
        className,
      )}
      type="button"
      onClick={handleToggle}
    >
      <ThemeModeIcon theme={isLight ? "light" : "dark"} />
      {/* The icon already says which mode is on, and `aria-label` says what the
          button does — so the word is the part narrow viewports can spare. */}
      <span className="hidden lg:inline">{isLight ? "Light" : "Dark"}</span>
    </Button>
  );
}
