"use client";

import type { ReactElement } from "react";
import type {
  LessonRequest,
  LessonReview,
} from "@/lib/agent-conversations/lesson-contract";

import { useTranslations } from "next-intl";
import { useEffect, useRef, useState } from "react";

import { conversationCommand } from "@/components/agents/conversation-request";
import { Button } from "@/components/ui/button";
import { subscribeDocumentVisibility } from "@/lib/sse-visibility";
import { lessonReview } from "@/lib/agent-conversations/lesson-contract";

export function TaskLessonReview({
  endpoint,
  runId,
  revisionId,
  resultSha256,
}: Omit<LessonRequest, "action"> & { endpoint: string }): ReactElement {
  const t = useTranslations("taskDetail.lessonVerification");
  const [review, setReview] = useState<LessonReview>();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState(false);
  const active = useRef<AbortController | null>(null);
  const opener = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const clear = () => {
      active.current?.abort();
      active.current = null;
      setReview(undefined);
      setPending(false);
    };
    const unsubscribe = subscribeDocumentVisibility({
      onHide: clear,
      onShow: clear,
    });
    window.addEventListener("pagehide", clear);

    return () => {
      active.current?.abort();
      unsubscribe();
      window.removeEventListener("pagehide", clear);
    };
  }, []);

  async function submit(action: LessonRequest["action"]): Promise<void> {
    if (active.current) return;
    const request = new AbortController();
    active.current = request;
    setPending(true);
    setError(undefined);

    try {
      const response = await conversationCommand<unknown>(
        endpoint,
        { action, runId, revisionId, resultSha256 },
        request.signal,
      );
      if (request.signal.aborted) return;
      const value = response.ok ? lessonReview.safeParse(response.value) : null;
      if (!value?.success) {
        setReview(undefined);
        setError(
          !response.ok && response.error === "unavailable"
            ? t("unavailable")
            : t("retry"),
        );
        return;
      }
      setReview(value.data);
    } finally {
      if (active.current === request) {
        active.current = null;
        setPending(false);
      }
    }
  }

  return (
    <section
      aria-busy={pending}
      aria-label={t("title")}
      className="flex flex-col items-start gap-2 text-xs"
      data-testid="lesson-review"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={opener}
          aria-expanded={Boolean(review)}
          disabled={pending}
          size="sm"
          type="button"
          variant="secondary"
          onClick={() =>
            review ? setReview(undefined) : void submit("review")
          }
        >
          {review ? t("close") : t("title")}
        </Button>
        <code className="break-all text-mute">{revisionId}</code>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {review ? (
        <>
          <div className="w-full rounded border border-line-soft bg-paper p-2">
            <code className="break-all">{review.path}</code>
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">
              {review.text}
            </pre>
          </div>
          <p role="status">{t(review.state)}</p>
          {review.state === "withdrawn" ? null : (
            <Button
              disabled={pending}
              size="sm"
              type="button"
              variant={review.state === "verified" ? "secondary" : "primary"}
              onClick={() => {
                opener.current?.focus();
                void submit(
                  review.state === "verified" ? "withdraw" : "confirm",
                );
              }}
            >
              {review.state === "verified" ? t("withdraw") : t("confirm")}
            </Button>
          )}
        </>
      ) : null}
    </section>
  );
}
