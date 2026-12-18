"use client";

import type { ReactElement } from "react";

import { useRouter } from "next/navigation";
import { useTransition } from "react";

import { Button } from "@/components/ui/button";

export function RepositoryRetry({ label }: { label: string }): ReactElement {
  const router = useRouter();
  const [pending, start] = useTransition();

  return (
    <Button
      aria-busy={pending}
      className="ml-2"
      disabled={pending}
      size="sm"
      type="button"
      variant="secondary"
      onClick={() => {
        if (!pending) start(() => router.refresh());
      }}
    >
      {label}
    </Button>
  );
}
