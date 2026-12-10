import type { ReactElement } from "react";
import type { TranscriptLabels } from "./transcript-view";

import { CheckIcon, ClipboardDocumentIcon } from "@heroicons/react/24/outline";
import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";

type CopyError = "copyError" | "loadError";
type TextSource = (signal: AbortSignal) => Promise<string | null>;

class CopySourceError extends Error {
  constructor(
    readonly status: "idle" | "loadError",
    cause?: unknown,
  ) {
    super("Full transcript content unavailable", { cause });
  }
}

async function readOriginal(
  source: TextSource,
  signal: AbortSignal,
): Promise<string> {
  let original: string | null;

  try {
    original = await source(signal);
  } catch (cause) {
    throw new CopySourceError("loadError", cause);
  }
  signal.throwIfAborted();
  // The disclosure already reports its own load failure.
  if (original === null) throw new CopySourceError("idle");

  return original;
}

async function writeItem(blob: Promise<Blob>): Promise<void> {
  await navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })]);
}

async function copyFullContent(
  source: TextSource,
  signal: AbortSignal,
): Promise<void> {
  const original = readOriginal(source, signal);

  if (
    typeof ClipboardItem === "function" &&
    typeof navigator.clipboard?.write === "function"
  ) {
    // WebKit requires the write to begin during the click, before fetch completes.
    const blob = original.then(
      (value) => new Blob([value], { type: "text/plain" }),
    );

    await Promise.all([blob, writeItem(blob)]);

    return;
  }
  const value = await original;

  signal.throwIfAborted();
  await navigator.clipboard.writeText(value);
}

function CopyErrorNotice({ error }: { error: CopyError }): ReactElement {
  const t = useTranslations("transcriptUser");

  return (
    <span
      className="max-w-40 text-xs font-normal normal-case tracking-normal text-danger"
      role="alert"
    >
      {t(error)}
    </span>
  );
}

export function CopyButton({
  text,
  labels,
}: {
  text: string | TextSource;
  labels: Pick<TranscriptLabels, "copy" | "copied">;
}): ReactElement {
  const [status, setStatus] = useState<
    "idle" | "pending" | "copied" | CopyError
  >("idle");
  const request = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      request.current?.abort();
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  async function copy(): Promise<void> {
    if (request.current) return;
    const controller = new AbortController();

    request.current = controller;
    if (timer.current) clearTimeout(timer.current);
    setStatus("pending");
    try {
      if (typeof text === "string") await navigator.clipboard.writeText(text);
      else await copyFullContent(text, controller.signal);
      if (controller.signal.aborted) return;
      setStatus("copied");
      timer.current = setTimeout(() => setStatus("idle"), 1200);
    } catch (error) {
      if (!controller.signal.aborted)
        setStatus(
          error instanceof CopySourceError ? error.status : "copyError",
        );
    } finally {
      controller.abort();
      request.current = null;
    }
  }

  return (
    <>
      <Button
        isIconOnly
        aria-busy={status === "pending"}
        aria-label={labels.copy}
        size="sm"
        title={status === "copied" ? labels.copied : labels.copy}
        variant="ghost"
        onClick={() => void copy()}
      >
        {status === "copied" ? (
          <CheckIcon aria-hidden className="size-4 text-good" />
        ) : (
          <ClipboardDocumentIcon aria-hidden className="size-4" />
        )}
      </Button>
      <span aria-live="polite" className="sr-only">
        {status === "copied" ? labels.copied : ""}
      </span>
      {status === "copyError" || status === "loadError" ? (
        <CopyErrorNotice error={status} />
      ) : null}
    </>
  );
}
