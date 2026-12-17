"use client";

import type { ReactElement, ReactNode } from "react";

import { PlusIcon } from "@heroicons/react/24/outline";
import clsx from "clsx";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useId, useState } from "react";

import { ScratchLauncher } from "@/components/scratch/scratch-launcher";
import { ModalSurface } from "@/components/ui/modal";
import { Button } from "@/components/ui/button";

export interface ScratchLaunchPopoverProps {
  label: string;
  title: string;
  projectId?: string | null;
  /**
   * `composer` is the Desk's full-width entry (ADR-172 D1). It opens the SAME
   * launcher dialog as `primary` but deliberately does NOT register the global
   * Cmd/Ctrl+K listener — the rail already owns that, and a second registration
   * would open two dialogs at once.
   */
  variant: "icon" | "primary" | "rail" | "composer";
  hint?: string;
  disabled?: boolean;
  shortcut?: ReactNode;
}

export function ScratchLaunchPopover({
  disabled = false,
  hint,
  label,
  projectId,
  shortcut,
  title,
  variant,
}: ScratchLaunchPopoverProps): ReactElement {
  const t = useTranslations("scratch");
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const titleId = useId();

  // Global Cmd/Ctrl+K opens the primary (portfolio) launcher. K is reliably
  // overridable where L often is not (FF binds Ctrl/Cmd+L to the address bar).
  // Only the primary instance listens so the per-project icon popovers do not
  // all open at once. Never fires while typing or when another modal is open.
  useEffect(() => {
    if (variant !== "primary") return undefined;

    function onHotkey(event: KeyboardEvent): void {
      if (
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== "k"
      ) {
        return;
      }
      if (disabled) return;

      const target = event.target as HTMLElement | null;

      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[aria-modal="true"]')) return;

      event.preventDefault();
      setOpen(true);
    }

    window.addEventListener("keydown", onHotkey);

    return () => window.removeEventListener("keydown", onHotkey);
  }, [variant, disabled]);

  const buttonClass =
    variant === "primary"
      ? "flex h-auto w-full items-center gap-2.5 rounded-[10px] bg-amber px-3 py-[11px] pl-3.5 font-sans text-[13.5px] font-semibold tracking-[-0.005em] text-on-amber shadow-[0_8px_24px_-10px_var(--amber),0_1px_0_rgba(255,255,255,0.18)_inset] transition-[transform,box-shadow,background] hover:-translate-y-px hover:bg-amber-2"
      : variant === "composer"
        ? "flex h-auto w-full items-center gap-3 rounded-[14px] border border-line bg-paper px-4 py-3.5 text-left font-sans text-[13.5px] text-mute shadow-[var(--shadow-sm)] transition-[border-color,box-shadow] hover:border-amber-line hover:text-ink"
        : variant === "rail"
          ? "inline-flex h-9 w-9 items-center justify-center rounded-[10px] bg-amber text-on-amber shadow-[0_8px_24px_-12px_var(--amber),0_1px_0_rgba(255,255,255,0.18)_inset] transition-[transform,box-shadow,background] hover:-translate-y-px hover:bg-amber-2"
          : "inline-flex h-5 w-5 items-center justify-center rounded-md text-mute hover:bg-ivory hover:text-amber";

  return (
    <>
      <Button
        aria-label={title}
        className={clsx(
          buttonClass,
          disabled && "pointer-events-none opacity-60",
        )}
        disabled={disabled}
        isIconOnly={variant === "icon" || variant === "rail"}
        size={variant === "icon" ? "sm" : "md"}
        title={title}
        type="button"
        variant={
          variant === "rail" || variant === "primary"
            ? "primary"
            : variant === "icon"
              ? "ghost"
              : "secondary"
        }
        onClick={() => setOpen(true)}
      >
        {variant === "primary" ? (
          <>
            <span className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-[7px] bg-white/20">
              <PlusIcon
                aria-hidden="true"
                className="h-3.5 w-3.5 stroke-[2.2]"
              />
            </span>
            <span className="flex-1 text-left">{label}</span>
            {shortcut}
          </>
        ) : variant === "composer" ? (
          <>
            <span className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-[9px] bg-amber text-on-amber">
              <PlusIcon aria-hidden="true" className="h-4 w-4 stroke-[2.2]" />
            </span>
            <span className="flex-1">{label}</span>
          </>
        ) : variant === "rail" ? (
          <PlusIcon aria-hidden="true" className="h-5 w-5 stroke-[2.2]" />
        ) : (
          <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 stroke-[2]" />
        )}
      </Button>

      {open ? (
        <ModalSurface
          disableTransform
          isOpen
          backdropClassName="z-[1000] bg-paper-warm/80 px-3 pt-[72px] backdrop-blur-[1px] sm:pt-[72px]"
          bodyClassName="p-3"
          busy={busy}
          closeLabel={t("close")}
          dialogClassName="w-full max-w-[900px] overflow-hidden rounded-[20px] bg-paper-warm"
          headerClassName="bg-[color-mix(in_oklab,var(--paper)_82%,var(--ivory)_18%)] px-4 py-3"
          placement="top"
          subtitle={hint}
          title={title}
          titleId={titleId}
          onClose={() => {
            if (!busy) setOpen(false);
          }}
        >
          <ScratchLauncher
            embedded
            initialProjectId={projectId ?? null}
            onBusyChange={setBusy}
            onLaunched={(response) => {
              setBusy(false);
              setOpen(false);
              router.push(
                response.dialogUrl ?? `/scratch-runs/${response.runId}`,
              );
            }}
          />
        </ModalSurface>
      ) : null}
    </>
  );
}
