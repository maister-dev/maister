"use client";

import type { ReactElement } from "react";

import { usePathname, useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import clsx from "clsx";

import { changeWorkspaceMode } from "@/lib/product-workspace/actions";
import { workspaceModeDestination } from "@/lib/product-workspace/navigation";
import type { ProductWorkspaceMode } from "@/lib/product-workspace/preferences";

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
  const effectiveMode =
    workspaceModeDestination(pathname, "product") === pathname
      ? "product"
      : /^\/projects\/[^/]+$/.test(pathname)
        ? "engineering"
        : mode;

  function choose(next: ProductWorkspaceMode): void {
    setError(false);
    startTransition(async () => {
      if (!(await changeWorkspaceMode(next))) {
        setError(true);
        return;
      }
      const destination = workspaceModeDestination(pathname, next);
      if (destination !== null && destination !== pathname)
        router.push(destination);
    });
  }

  return (
    <div className={mobile ? "mb-3" : "hidden md:block"}>
      <div
        aria-label={label}
        role="group"
        data-testid={
          mobile ? "workspace-mode-mobile" : "workspace-mode-desktop"
        }
        className="inline-flex shrink-0 rounded-full border border-line bg-ivory p-0.5 text-xs"
      >
        {(["engineering", "product"] as const).map((value) => (
          <button
            key={value}
            type="button"
            disabled={pending}
            aria-pressed={effectiveMode === value}
            className={clsx(
              "rounded-full px-2.5 py-1 font-semibold",
              effectiveMode === value
                ? "bg-paper text-ink shadow-[var(--shadow-sm)]"
                : "text-mute hover:text-ink",
            )}
            onClick={() => choose(value)}
          >
            {value === "product" ? product : engineering}
          </button>
        ))}
      </div>
      {error ? (
        <p role="alert" className="text-xs text-danger">
          {failed}
        </p>
      ) : null}
    </div>
  );
}
