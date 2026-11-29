"use client";

import type { ReactElement } from "react";

import { ArrowPathIcon } from "@heroicons/react/24/outline";
import { useState } from "react";

import { Button } from "@/components/ui/button";

async function postJson(url: string, body: unknown = {}): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      message?: string;
    } | null;

    throw new Error(payload?.message ?? `request failed: ${response.status}`);
  }
}

interface SourceActionProps {
  slug: string;
  sourceId: string;
  label: string;
}

interface SourceAllActionProps {
  slug: string;
  label: string;
  disabled: boolean;
}

export function BrainSourceReindexAction({
  slug,
  sourceId,
  label,
}: SourceActionProps): ReactElement {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(): Promise<void> {
    setPending(true);
    setError(null);

    try {
      await postJson(
        `/api/projects/${encodeURIComponent(slug)}/brain/sources/${encodeURIComponent(sourceId)}/reindex`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button
        data-testid={`brain-source-reindex-${sourceId}`}
        disabled={pending}
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => void run()}
      >
        <ArrowPathIcon className="h-3.5 w-3.5" />
        {label}
      </Button>
      {error ? (
        <span className="text-[11px] text-red-700" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}

export function BrainSourceReindexAllAction({
  slug,
  label,
  disabled,
}: SourceAllActionProps): ReactElement {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(): Promise<void> {
    setPending(true);
    setError(null);

    try {
      await postJson(
        `/api/projects/${encodeURIComponent(slug)}/brain/sources/reindex`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <Button
        data-testid="brain-source-reindex-all"
        disabled={disabled || pending}
        size="sm"
        type="button"
        variant="secondary"
        onClick={() => void run()}
      >
        <ArrowPathIcon className="h-3.5 w-3.5" />
        {label}
      </Button>
      {error ? (
        <span className="text-[11px] text-red-700" role="alert">
          {error}
        </span>
      ) : null}
    </span>
  );
}
