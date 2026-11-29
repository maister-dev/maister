"use client";

import { createContext } from "react";

export const ProductArtifactSelection = createContext<
  ((revisionId: string, initiator: HTMLButtonElement) => void) | null
>(null);

export function productArtifactReference(
  href: string | undefined,
): string | undefined {
  return /^\?artifact=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(
    href ?? "",
  )?.[1];
}
