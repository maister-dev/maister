"use client";

import type { ReactElement } from "react";
import type { ProductWorkspaceMode } from "@/lib/product-workspace/preferences";

import { Button } from "@heroui/react";
import { usePathname, useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import clsx from "clsx";

import { changeWorkspaceMode } from "@/lib/product-workspace/actions";
import {
  workspaceModeDestination,
  workspacePresentation,
} from "@/lib/product-workspace/navigation";

export interface WorkspaceSwitchProps {
  mode: ProductWorkspaceMode;
  engineering: string;
  product: string;
  label: string;
  failed: string;
  mobile?: boolean;
}

export function WorkspaceSwitch({
  mode,
  engineering,
  product,
  label,
  failed,
  mobile,
}: WorkspaceSwitchProps): ReactElement {
  const pathname = usePathname();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState(false);
  const effectiveMode = workspacePresentation(pathname, mode);

  function choose(next: ProductWorkspaceMode): void {
    setError(false);
    startTransition(async () => {
      try {
        if (!(await changeWorkspaceMode(next))) {
          setError(true);

          return;
        }
        const destination = workspaceModeDestination(pathname, next);

        if (destination !== null && destination !== pathname)
          router.push(destination);
      } catch {
        setError(true);
      }
    });
  }

  return (
    <div className={mobile ? "mb-3" : "hidden md:block"}>
      <div
        aria-label={label}
        className="inline-flex shrink-0 rounded-full border border-line bg-ivory p-0.5 text-xs"
        data-testid={
          mobile ? "workspace-mode-mobile" : "workspace-mode-desktop"
        }
        role="group"
      >
        {(["engineering", "product"] as const).map((value) => (
          <Button
            key={value}
            aria-pressed={effectiveMode === value}
            className={clsx(
              "rounded-full px-2.5 py-1 font-semibold",
              effectiveMode === value
                ? "bg-paper text-ink shadow-[var(--shadow-sm)]"
                : "text-mute hover:text-ink",
            )}
            isDisabled={pending}
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => choose(value)}
          >
            {value === "product" ? product : engineering}
          </Button>
        ))}
      </div>
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {failed}
        </p>
      ) : null}
    </div>
  );
}
