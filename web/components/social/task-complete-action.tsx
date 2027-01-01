"use client";

import type { ReactElement } from "react";
import type { NonCodeResultAcceptance } from "@/lib/run-results/retained-result-digest";

import { CheckIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { readApiError } from "@/lib/api-error";

export type TaskCompleteActionLabels = {
  complete: string;
  completing: string;
  error: string;
};

export function TaskCompleteAction({
  slug,
  taskNumber,
  expectedRevision,
  nonCodeAcceptance,
  labels,
}: {
  slug: string;
  taskNumber: number;
  expectedRevision: number;
  nonCodeAcceptance?: NonCodeResultAcceptance;
  labels: TaskCompleteActionLabels;
}): ReactElement {
  const router = useRouter();
  const tApiErrors = useTranslations("apiErrors");
  const [busy, setBusy] = useState(false);
  const [, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  async function complete(): Promise<void> {
    setBusy(true);
    setError(null);

    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(slug)}/tasks/${taskNumber}/complete`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedRevision,
            ...(nonCodeAcceptance ? { nonCodeAcceptance } : {}),
          }),
        },
      );

      if (!response.ok) {
        setError(await readApiError(response, tApiErrors));

        return;
      }

      startTransition(() => router.refresh());
    } catch {
      setError(labels.error);
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <Button
        data-testid="task-complete-action"
        disabled={busy}
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => void complete()}
      >
        <CheckIcon aria-hidden="true" className="h-3.5 w-3.5" />
        {busy ? labels.completing : labels.complete}
      </Button>
      {error ? (
        <span
          aria-live="polite"
          className="max-w-72 font-mono text-[10.5px] text-danger"
          role="alert"
        >
          {error}
        </span>
      ) : null}
    </span>
  );
}
