"use client";

import type { ReactElement } from "react";

import { useRouter } from "next/navigation";
import { useTransition } from "react";

export function RepositoryRetry({ label }: { label: string }): ReactElement {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <button
      type="button"
      className="ml-2 underline"
      aria-disabled={pending}
      onClick={() => {
        if (!pending) start(() => router.refresh());
      }}
    >
      {label}
    </button>
  );
}
