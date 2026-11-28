"use client";

import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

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
      <button
        type="button"
        className="rounded bg-ivory px-2 py-1 font-semibold"
        onClick={() => {
          void copy();
        }}
      >
        {t("copyLink")}
      </button>
      {copied ? (
        <p role="status" className="pt-1">
          {t("linkCopied")}
        </p>
      ) : null}
      {selectable ? (
        <input
          aria-label={t("copyLink")}
          readOnly
          value={selectable}
          onFocus={(event) => event.currentTarget.select()}
          className="mt-1 w-full rounded border border-line px-1"
        />
      ) : null}
    </details>
  );
}
