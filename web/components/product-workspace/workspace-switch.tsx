"use client";

import type { ReactElement } from "react";
import type { ProductWorkspaceMode } from "@/lib/product-workspace/preferences";

import { usePathname, useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { changeWorkspaceMode } from "@/lib/product-workspace/actions";
import {
  workspaceModeDestination,
  workspacePresentation,
} from "@/lib/product-workspace/navigation";
import { Tabs } from "@/components/navigation/tabs";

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
      <Tabs
        activeKey={effectiveMode}
        ariaLabel={label}
        disabled={pending}
        items={[
          { key: "engineering", label: engineering },
          { key: "product", label: product },
        ]}
        mode="group"
        size="md"
        testId={mobile ? "workspace-mode-mobile" : "workspace-mode-desktop"}
        tone="sans"
        onSelect={(value) => {
          if (value === "engineering" || value === "product") choose(value);
        }}
      />
      {error ? (
        <p className="text-xs text-danger" role="alert">
          {failed}
        </p>
      ) : null}
    </div>
  );
}
