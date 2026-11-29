"use client";

import type { ReactElement, ReactNode } from "react";
import type { ProductWorkspaceMode } from "@/lib/product-workspace/preferences";

import { usePathname } from "next/navigation";

import { workspacePresentation } from "@/lib/product-workspace/navigation";

export function WorkspaceRail({
  preference,
  engineering,
  product,
}: {
  preference?: ProductWorkspaceMode;
  engineering: ReactNode;
  product: ReactNode;
}): ReactElement {
  const pathname = usePathname();
  const mode = preference && workspacePresentation(pathname, preference);

  return <>{mode === "product" ? product : engineering}</>;
}
