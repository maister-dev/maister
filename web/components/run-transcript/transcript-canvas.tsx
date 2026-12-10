"use client";

import type { ComponentProps, ReactElement } from "react";

import { useLayoutEffect, useRef } from "react";
import { useTranslations } from "next-intl";

import { TranscriptView, type TranscriptMode } from "./transcript-view";
import { replaceTranscriptUrl, useTranscriptSearch } from "./transcript-url";

import { Button } from "@/components/ui/button";

function readingAnchor(canvas: HTMLElement) {
  const list = canvas.querySelector<HTMLElement>("[data-transcript-list]");

  if (!list) return null;
  let scroller: HTMLElement | null = list;

  while (
    scroller &&
    !(
      scroller.scrollHeight > scroller.clientHeight &&
      /auto|scroll/.test(getComputedStyle(scroller).overflowY)
    )
  )
    scroller = scroller.parentElement;
  scroller ??=
    document.scrollingElement instanceof HTMLElement
      ? document.scrollingElement
      : null;
  if (!scroller || scroller.scrollTop <= 0) return null;
  const top =
    scroller === document.scrollingElement
      ? 0
      : Math.max(0, scroller.getBoundingClientRect().top);
  const bottom =
    scroller === document.scrollingElement
      ? window.innerHeight
      : Math.min(window.innerHeight, scroller.getBoundingClientRect().bottom);

  for (const row of list.querySelectorAll<HTMLElement>(
    "[data-transcript-message-id]",
  )) {
    const rect = row.getBoundingClientRect();

    if (
      rect.bottom > top &&
      rect.top < bottom &&
      row.dataset.transcriptMessageId
    )
      return { id: row.dataset.transcriptMessageId, scroller, top: rect.top };
  }

  return null;
}

export function TranscriptCanvas({
  defaultMode = "detailed",
  viewParameter = "transcriptView",
  ...props
}: Omit<ComponentProps<typeof TranscriptView>, "mode"> & {
  defaultMode?: TranscriptMode;
  viewParameter?: "transcriptView" | "peekTranscriptView";
}): ReactElement {
  const t = useTranslations("transcriptView");
  const search = useTranscriptSearch();
  const value = new URLSearchParams(search).get(viewParameter);
  const mode =
    value === "compact" || value === "detailed" ? value : defaultMode;
  const canvas = useRef<HTMLDivElement>(null);
  const anchor = useRef<ReturnType<typeof readingAnchor>>(null);

  function select(next: TranscriptMode): void {
    if (next === mode) return;
    if (canvas.current) anchor.current = readingAnchor(canvas.current);
    const url = new URL(window.location.href);

    url.searchParams.set(viewParameter, next);
    replaceTranscriptUrl(url);
  }

  useLayoutEffect(() => {
    const previous = anchor.current;

    anchor.current = null;
    if (!previous || !canvas.current) return;
    const row = Array.from(
      canvas.current.querySelectorAll<HTMLElement>(
        "[data-transcript-message-id]",
      ),
    ).find((entry) => entry.dataset.transcriptMessageId === previous.id);

    if (row)
      previous.scroller.scrollTop +=
        row.getBoundingClientRect().top - previous.top;
  }, [mode]);

  return (
    <div
      ref={canvas}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      data-transcript-mode={mode}
    >
      <div
        aria-label={t("label")}
        className="flex flex-none gap-1 px-4 py-1"
        role="group"
      >
        {(["compact", "detailed"] as const).map((choice) => (
          <Button
            key={choice}
            aria-pressed={mode === choice}
            size="sm"
            variant={mode === choice ? "secondary" : "ghost"}
            onPress={() => select(choice)}
          >
            {t(choice)}
          </Button>
        ))}
      </div>
      <TranscriptView
        {...props}
        labels={{ ...props.labels, toolFailed: t("toolFailed") }}
        mode={mode}
      />
    </div>
  );
}
