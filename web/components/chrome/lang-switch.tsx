"use client";

import type { Locale } from "@/lib/i18n";
import type { ReactElement } from "react";

import { useTransition } from "react";
import { useLocale } from "next-intl";
import clsx from "clsx";

import { setLocale } from "@/app/actions/locale";
import { Button } from "@/components/ui/button";

export interface LangSwitchProps {
  className?: string;
}

export function LangSwitch({ className }: LangSwitchProps): ReactElement {
  const locale = useLocale();
  const [isPending, startTransition] = useTransition();

  const current = (locale === "ru" ? "ru" : "en") as Locale;
  const other: Locale = current === "en" ? "ru" : "en";

  const handleToggle = () => {
    startTransition(() => {
      void setLocale(other);
    });
  };

  return (
    <Button
      aria-label={`Switch language to ${other.toUpperCase()}`}
      className={clsx(
        "shrink-0 px-2.5 font-mono text-[11px] text-mute",
        className,
      )}
      disabled={isPending}
      size="md"
      type="button"
      onClick={handleToggle}
    >
      <b className="font-semibold text-ink">{current.toUpperCase()}</b>
      {/* The target locale is decoration below `lg` — `aria-label` above names
          the whole action, so narrow viewports lose 30px and no meaning. */}
      <span className="hidden text-mute lg:inline">
        · {other.toUpperCase()}
      </span>
    </Button>
  );
}
