"use client";

import type { ReactElement } from "react";

import { BookOpenIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useTranslations } from "next-intl";

import { useLibrarian } from "@/components/librarian/librarian-provider";
import { Button } from "@/components/ui/button";

// ADR-191 D1/D2: the entry names the indicator STATE in its accessible name
// and shows it as a dot — never a number. Only `action_required` wears the
// attention tone; it is the one state the reader can act on.
export function LibrarianTrigger(): ReactElement | null {
  const t = useTranslations("librarian");
  const librarian = useLibrarian();

  if (!librarian) return null;
  const { indicator } = librarian;
  const open = librarian.open && !librarian.suspended;
  const label =
    indicator === "none"
      ? t("entryLabel")
      : `${t("entryLabel")} — ${t(`indicator_${indicator}`)}`;

  return (
    <Button
      aria-controls="librarian-panel"
      aria-expanded={open}
      aria-label={label}
      className={clsx(
        "relative shrink-0 px-2.5 font-mono text-[11px] text-mute",
        open && "border-mute text-ink",
      )}
      data-indicator={indicator}
      data-testid="librarian-trigger"
      size="md"
      title={label}
      type="button"
      onClick={(event) =>
        open
          ? librarian.closePanel()
          : librarian.openPanel(event.currentTarget as HTMLButtonElement)
      }
    >
      <BookOpenIcon aria-hidden className="h-4 w-4" />
      <span className="hidden md:inline">{t("entryLabel")}</span>
      {indicator === "none" ? null : (
        <span
          aria-hidden
          className={clsx(
            "absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full border-2 border-paper-warm",
            indicator === "action_required" ? "bg-amber" : "bg-mute",
          )}
          data-testid="librarian-indicator-dot"
        />
      )}
    </Button>
  );
}
