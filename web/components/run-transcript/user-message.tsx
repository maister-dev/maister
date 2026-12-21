"use client";

import type { ReactElement, ReactNode } from "react";
import type { TranscriptLabels, TranscriptMessage } from "./transcript-view";
import type { UserTextSegment } from "./user-message-presentation";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { CopyButton } from "./copy-button";
import { readFullTranscriptContent } from "./read-full-content";
import { splitUserText } from "./user-message-presentation";
import { useUserMessageExpansion } from "./use-user-message-expansion";

function Skills({
  segment,
  messageId,
}: {
  segment: Extract<UserTextSegment, { kind: "skills" }>;
  messageId: string;
}): ReactElement {
  const t = useTranslations("transcriptUser");
  const [open, setOpen] = useUserMessageExpansion(
    messageId,
    `skills:${segment.ordinal}`,
  );

  return (
    <details
      className="my-1 rounded border border-amber-line bg-paper px-2 py-1"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary
        className="cursor-pointer font-mono text-[11px] text-amber"
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          if (!event.repeat) setOpen(!open);
        }}
      >
        {t("skills", { count: segment.count })}
      </summary>
      {open ? (
        <div className="whitespace-pre-wrap break-words">{segment.text}</div>
      ) : null}
    </details>
  );
}

function compactSegments(
  segments: readonly UserTextSegment[],
  skillsLabel: (count: number) => string,
): string {
  return segments
    .map((segment) =>
      segment.kind === "text"
        ? segment.text
        : skillsLabel(segment.count) +
          (segment.text.match(/(?:\r\n|\r|\n)$/)?.[0] ?? ""),
    )
    .join("");
}

export function CompactUserText({ text }: { text: string }): ReactElement {
  const t = useTranslations("transcriptUser");

  return (
    <>
      {compactSegments(splitUserText(text), (count) => t("skills", { count }))}
    </>
  );
}

export function UserMessage({
  message,
  repeated,
  compact = false,
  labels,
  userLabel,
  action,
  attachments,
}: {
  message: TranscriptMessage;
  repeated: boolean;
  compact?: boolean;
  labels: TranscriptLabels;
  userLabel?: string | null;
  action?: ReactNode;
  attachments: ReactNode;
}): ReactElement {
  const t = useTranslations("transcriptUser");
  const [open, setOpen] = useUserMessageExpansion(message.id, "message");
  const [fullText, setFullText] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const request = useRef<Promise<string | null> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const active = useRef(true);
  const text = fullText ?? message.content;
  const complete = !message.preview || fullText !== null;
  const segments = splitUserText(text);
  const delivery =
    message.delivery === "queued" || message.delivery === "steered"
      ? labels.deliveryBadge?.(message.delivery)
      : null;
  const repairTurnBadge = message.outputRepairTurn
    ? (labels.outputRepairTurnBadge?.(message.outputRepairTurn) ??
      `Repair ${message.outputRepairTurn.round} of ${message.outputRepairTurn.maxTurns}`)
    : null;

  useEffect(() => {
    active.current = true;

    return () => {
      active.current = false;
      controller.current?.abort();
    };
  }, []);

  async function loadContent(): Promise<string | null> {
    if (!message.preview || fullText !== null) return text;
    if (request.current) return request.current;
    const abort = new AbortController();

    controller.current = abort;
    setLoadFailed(false);
    setLoading(true);
    setRetry(0);
    request.current = readFullTranscriptContent(
      message.preview.fullContentHref,
      abort.signal,
      setRetry,
    )
      .then((original) => {
        if (abort.signal.aborted) return null;
        setFullText(original);

        return original;
      })
      .catch(() => {
        if (active.current) setLoadFailed(true);

        return null;
      });
    try {
      return await request.current;
    } finally {
      request.current = null;
      if (active.current) setLoading(false);
    }
  }

  return (
    <article
      className="group ml-auto max-w-[88%] min-w-0 overflow-hidden break-words rounded-lg border border-amber-line bg-amber-soft px-3 py-2.5 text-ink"
      data-testid="compact-user-message"
    >
      <div className="mb-1 flex min-w-0 flex-wrap items-center justify-between gap-3 font-mono text-[10px] uppercase tracking-[0.08em] text-mute">
        <span className="min-w-0 truncate">{userLabel ?? message.role}</span>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          {repairTurnBadge ? (
            <span
              className="rounded-full border border-amber-line bg-paper px-2 py-0.5 normal-case tracking-normal text-amber"
              data-repair-mode={message.outputRepairTurn?.sessionMode}
              data-repair-round={message.outputRepairTurn?.round}
              data-testid="transcript-repair-turn-badge"
            >
              {repairTurnBadge}
            </span>
          ) : null}
          {delivery ? (
            <span
              className="rounded-full border border-amber-line bg-paper px-2 py-0.5 normal-case tracking-normal text-amber"
              data-delivery={message.delivery}
              data-testid="scratch-delivery-badge"
            >
              {delivery}
            </span>
          ) : null}
          <CopyButton labels={labels} text={complete ? text : loadContent} />
          {action}
          {message.createdAt ? (
            <span suppressHydrationWarning>
              {new Date(message.createdAt).toLocaleString()}
            </span>
          ) : null}
        </div>
      </div>
      {!open && !repeated ? (
        <p
          className="line-clamp-4 whitespace-pre-wrap break-words text-[13px] leading-[1.55]"
          data-testid="user-message-preview"
        >
          {compactSegments(segments, (count) => t("skills", { count }))}
        </p>
      ) : null}
      <details
        open={open}
        onToggle={(event) => {
          const next = event.currentTarget.open;

          setOpen(next);
        }}
      >
        <summary
          className="cursor-pointer font-mono text-[11px] text-amber"
          onClick={() => {
            if (!open && !complete) void loadContent();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            if (event.repeat) return;
            if (!open && !complete) void loadContent();
            setOpen(!open);
          }}
        >
          {!open && repeated
            ? t("repeated")
            : open
              ? t("collapse")
              : complete
                ? t("show", { count: text.length })
                : t("showFull")}
        </summary>
        {open ? (
          complete ? (
            <div className="whitespace-pre-wrap break-words text-[13px] leading-[1.55]">
              {segments.map((segment) =>
                segment.kind === "text" ? (
                  <span key={segment.start}>{segment.text}</span>
                ) : compact ? (
                  <span key={segment.start} className="text-mute">
                    {t("skills", { count: segment.count })}
                    {"\n"}
                  </span>
                ) : (
                  <Skills
                    key={segment.start}
                    messageId={message.id}
                    segment={segment}
                  />
                ),
              )}
            </div>
          ) : (
            <button
              className="rounded border border-line px-2 py-1 text-[12px]"
              disabled={loading}
              type="button"
              onClick={() => void loadContent()}
            >
              {t("load")}
            </button>
          )
        ) : null}
      </details>
      {loading ? (
        <p aria-live="polite" className="text-[12px]">
          {retry ? t("retrying", { count: retry }) : t("loading")}
        </p>
      ) : null}
      {loadFailed ? (
        <p className="text-[12px] text-danger" role="alert">
          {t("loadError")}
        </p>
      ) : null}
      {attachments}
    </article>
  );
}
