"use client";

import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";

export function ShareResult({
  revisionId,
  runId,
}: {
  revisionId?: string;
  runId: string;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const pathname = `/product/shared/${encodeURIComponent(runId)}`;
  const [copied, setCopied] = useState(false);
  const [selectable, setSelectable] = useState("");
  const destination = revisionId
    ? `${pathname}?artifact=${encodeURIComponent(revisionId)}`
    : pathname;

  async function copy(): Promise<void> {
    const url = new URL(destination, window.location.origin).href;

    setCopied(false);
    setSelectable("");
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setSelectable(url);
    }
  }

  return (
    <details className="mb-2 rounded-md border border-line bg-paper p-2 text-xs">
      <summary className="cursor-pointer font-semibold">{t("share")}</summary>
      <p className="my-1 text-mute">{t("shareAudience")}</p>
      <Button
        className="rounded bg-ivory px-2 py-1 font-semibold"
        size="sm"
        type="button"
        variant="ghost"
        onClick={() => {
          void copy();
        }}
      >
        {t("copyLink")}
      </Button>
      {copied ? (
        <p className="pt-1" role="status">
          {t("linkCopied")}
        </p>
      ) : null}
      {selectable ? (
        <TextField
          readOnly
          aria-label={t("copyLink")}
          className="mt-1 w-full rounded border border-line px-1"
          size="sm"
          value={selectable}
          onFocus={(event) => event.currentTarget.select()}
        />
      ) : null}
    </details>
  );
}
