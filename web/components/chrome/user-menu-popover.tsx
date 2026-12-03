"use client";

import type { NavUser } from "@/components/chrome/user-menu";
import type { ReactElement } from "react";

import {
  ArrowRightStartOnRectangleIcon,
  ChevronDownIcon,
} from "@heroicons/react/24/outline";
import Link from "next/link";
import { useState } from "react";
import { useFormStatus } from "react-dom";

import { Button } from "@/components/ui/button";
import { PopoverSurface } from "@/components/ui/popover-surface";
import { StatusChip } from "@/components/ui/status-chip";
import { clearStructuredAskDrafts } from "@/lib/structured-ask-draft";

function SignOutSubmitButton({ label }: { label: string }): ReactElement {
  const { pending } = useFormStatus();

  return (
    <Button
      fullWidth
      className="justify-start gap-2 px-3 font-mono"
      disabled={pending}
      isPending={pending}
      type="submit"
      variant="ghost"
    >
      <ArrowRightStartOnRectangleIcon
        aria-hidden="true"
        className="h-4 w-4 shrink-0 opacity-80"
      />
      <span>{label}</span>
    </Button>
  );
}

interface UserMenuPopoverProps {
  user: NavUser;
  label: string;
  roleLabel: string;
  settingsLabel: string;
  passwordLabel: string;
  signOutLabel: string;
  signOutAction: () => Promise<void>;
}

export function UserMenuPopover({
  label,
  passwordLabel,
  roleLabel,
  settingsLabel,
  signOutAction,
  signOutLabel,
  user,
}: UserMenuPopoverProps): ReactElement {
  const [open, setOpen] = useState(false);
  const links = [
    { href: "/account", name: settingsLabel },
    ...(user.canChangePassword !== false
      ? [{ href: "/account/password", name: passwordLabel }]
      : []),
  ];

  return (
    <PopoverSurface
      ariaLabel={label}
      className="w-[260px] overflow-hidden"
      isOpen={open}
      layer="top-nav"
      placement="bottom end"
      trigger={
        <Button
          className="min-w-0 max-w-full gap-1 rounded-full pl-1.5 pr-2.5 font-mono text-[11px] sm:gap-2"
          size="md"
        >
          <span className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full border border-amber-line bg-amber-soft text-[10.5px] font-bold text-amber">
            {user.initials}
          </span>
          <span className="min-w-0 max-w-[48px] truncate lg:max-w-[180px]">
            {user.name}
          </span>
          <ChevronDownIcon
            aria-hidden
            className={
              open ? "h-3.5 w-3.5 shrink-0 rotate-180" : "h-3.5 w-3.5 shrink-0"
            }
          />
        </Button>
      }
      onOpenChange={setOpen}
    >
      <div className="border-b border-line bg-ivory px-4 py-3">
        <div className="truncate text-[13px] font-semibold text-ink">
          {user.name}
        </div>
        <div className="mt-1 truncate font-mono text-[10.5px] text-mute">
          {user.email}
        </div>
        <StatusChip className="mt-2" tone="info">
          {roleLabel}
        </StatusChip>
      </div>
      <nav aria-label={label} className="flex flex-col p-1.5">
        {links.map(({ href, name }) => (
          <Link
            key={href}
            className="rounded-lg px-3 py-2.5 font-mono text-[11px] font-semibold text-ink-2 hover:bg-ivory hover:text-ink focus-visible:outline-amber"
            href={href}
            onNavigate={() => setOpen(false)}
          >
            {name}
          </Link>
        ))}
      </nav>
      <form
        action={signOutAction}
        className="border-t border-line p-1.5"
        onSubmit={clearStructuredAskDrafts}
      >
        <SignOutSubmitButton label={signOutLabel} />
      </form>
    </PopoverSurface>
  );
}
