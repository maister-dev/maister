"use client";

import type { ReactElement, ReactNode } from "react";
import type { ProductArtifactLink } from "@/lib/product-workspace/artifact-read";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import {
  ARTIFACT_PREVIEW_MAX_BYTES,
  ARTIFACT_PREVIEW_TRUNCATED_HEADER,
} from "@/lib/http/artifact-preview";
import { buildStaticPreview, type PreviewTarget } from "./static-preview";
import { submitProductFeedback } from "@/lib/product-workspace/feedback-actions";
import { lookupPinnedArtifact } from "@/lib/product-workspace/actions";
import { ProductArtifactSelection } from "./artifact-selection";
import { ShareResult } from "./share-result";
import { TaskHandoff, type HandoffContext } from "./task-handoff";

type LoadedFrame = {
  document: string;
  targets: PreviewTarget[];
  channel: string;
};
type PayloadState =
  | { kind: "loading" }
  | { kind: "error"; http?: number }
  | { kind: "ready"; frame: LoadedFrame };

type FeedbackDraft = { comment: string; intentKey: string; targetId: string };
type PreviewControls = {
  canAnnotate: boolean;
  followupProjectSlug?: string;
  draft?: FeedbackDraft;
  onDraft: (next: FeedbackDraft | undefined) => void;
};

function ArtifactPreview({
  item,
  runId,
  close,
  controls,
  canShare,
  handoff,
}: {
  item: ProductArtifactLink;
  runId: string;
  close: () => void;
  controls: PreviewControls;
  canShare: boolean;
  handoff?: HandoffContext;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const iframe = useRef<HTMLIFrameElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLElement>(null);
  const [state, setState] = useState<PayloadState>({ kind: "loading" });
  const [target, setTarget] = useState<PreviewTarget | null>();
  const [attempt, setAttempt] = useState(0);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<
    "accepted" | "superseded" | "failed" | null
  >(null);
  const selected =
    target !== undefined
      ? target
      : state.kind === "ready"
        ? state.frame.targets.find(
            (item) => item.id === controls.draft?.targetId,
          )
        : undefined;
  const retainedDraft = useRef(controls.draft);
  useLayoutEffect(() => {
    retainedDraft.current = controls.draft;
  }, [controls.draft]);

  function choose(next: PreviewTarget | null): void {
    setTarget(next);
    setNotice(null);
    if (next && retainedDraft.current?.targetId !== next.id) {
      const draft = {
        targetId: next.id,
        comment: retainedDraft.current?.comment ?? "",
        intentKey: crypto.randomUUID(),
      };
      retainedDraft.current = draft;
      controls.onDraft(draft);
    }
  }

  async function send(): Promise<void> {
    const intent = retainedDraft.current;
    if (
      !intent ||
      intent.targetId !== selected?.id ||
      !intent.comment.trim() ||
      sending
    )
      return;
    setSending(true);
    setNotice(null);
    try {
      const result = await submitProductFeedback(runId, {
        ...intent,
        revisionId: item.revisionId,
      });
      setNotice(result.state === "invalid" ? "failed" : result.state);
      if (result.state === "accepted" && retainedDraft.current === intent) {
        retainedDraft.current = undefined;
        controls.onDraft(undefined);
      }
    } catch {
      setNotice("failed");
    } finally {
      setSending(false);
    }
  }

  useEffect(() => closeButton.current?.focus(), []);
  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent): void {
      if (
        event.key === "Escape" &&
        event.target instanceof Node &&
        preview.current?.contains(event.target)
      )
        close();
    }

    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [close]);
  useEffect(() => {
    const abort = new AbortController();
    const url = `/api/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(item.artifactId)}/payload?view=preview`;
    async function load(): Promise<void> {
      try {
        const response = await fetch(url, {
          signal: abort.signal,
          cache: "no-store",
        });
        if (
          !response.ok ||
          response.headers.get(ARTIFACT_PREVIEW_TRUNCATED_HEADER) === "true"
        ) {
          if (!abort.signal.aborted)
            setState({ kind: "error", http: response.status });
          return;
        }
        const bytes = await response.arrayBuffer();
        if (
          bytes.byteLength === 0 ||
          bytes.byteLength > ARTIFACT_PREVIEW_MAX_BYTES
        )
          throw new Error("Unexpected preview length");
        const digest = Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
          (byte) => byte.toString(16).padStart(2, "0"),
        ).join("");
        if (digest !== item.digest)
          throw new Error("Preview integrity mismatch");
        const channel = crypto.randomUUID().replaceAll("-", "");
        const frame = buildStaticPreview(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
          channel,
        );
        if (!abort.signal.aborted)
          setState({ kind: "ready", frame: { ...frame, channel } });
      } catch {
        if (!abort.signal.aborted) setState({ kind: "error" });
      }
    }
    void load();
    return () => abort.abort();
  }, [attempt, item.artifactId, item.digest, runId]);
  useEffect(() => {
    if (state.kind !== "ready") return;
    const frame = state.frame;
    function selection(event: MessageEvent): void {
      if (
        event.source !== iframe.current?.contentWindow ||
        event.origin !== "null" ||
        event.data?.channel !== frame.channel
      )
        return;
      const selected = frame.targets.find((row) => row.id === event.data.id);
      if (selected) setTarget(selected);
    }
    window.addEventListener("message", selection);
    return () => window.removeEventListener("message", selection);
  }, [state]);

  return (
    <aside
      aria-label={t("preview")}
      className="min-w-0 rounded-lg border border-line bg-paper p-3"
      ref={preview}
    >
      <header className="mb-2 flex items-center justify-between gap-2">
        <h2 className="truncate text-sm font-semibold">
          {item.title} · v{item.number}
        </h2>
        <button
          ref={closeButton}
          className="shrink-0 text-xs text-mute"
          type="button"
          onClick={close}
        >
          {t("closePreview")}
        </button>
      </header>
      {canShare ? (
        <ShareResult runId={runId} revisionId={item.revisionId} />
      ) : null}
      {handoff ? <TaskHandoff context={handoff} selected={item} /> : null}
      {state.kind === "loading" ? (
        <p role="status" className="text-sm text-mute">
          {t("previewLoading")}
        </p>
      ) : null}
      {state.kind === "error" ? (
        <div role="alert" className="text-sm text-mute">
          {t(
            state.http === 403 || state.http === 401 || state.http === 409
              ? "previewDenied"
              : state.http === 410 || state.http === 404
                ? "previewGone"
                : state.http === 503
                  ? "previewHostUnavailable"
                  : "previewFailed",
          )}{" "}
          <button
            type="button"
            className="font-semibold"
            onClick={() => {
              setState({ kind: "loading" });
              setAttempt((value) => value + 1);
            }}
          >
            {t("retry")}
          </button>
        </div>
      ) : null}
      {state.kind === "ready" ? (
        <>
          <iframe
            ref={iframe}
            title={item.title}
            sandbox="allow-scripts"
            srcDoc={state.frame.document}
            className="h-[min(65vh,720px)] w-full rounded-md border border-line bg-white"
          />
          {state.frame.targets.length ? (
            <label className="mt-2 flex max-w-full flex-col gap-1 text-xs text-mute">
              {t("previewElement")}
              <select
                value={selected?.id ?? ""}
                onKeyDown={(event) => {
                  if (
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    (event.key !== "ArrowUp" && event.key !== "ArrowDown")
                  )
                    return;
                  event.preventDefault();
                  const index = state.frame.targets.findIndex(
                    (row) => row.id === selected?.id,
                  );
                  const next = index + (event.key === "ArrowDown" ? 1 : -1);
                  if (next >= -1 && next < state.frame.targets.length)
                    choose(state.frame.targets[next] ?? null);
                }}
                onChange={(event) =>
                  choose(
                    state.frame.targets.find(
                      (row) => row.id === event.target.value,
                    ) ?? null,
                  )
                }
                className="min-w-0 rounded border border-line bg-paper px-2 py-1 text-ink"
              >
                <option value="">{t("chooseElement")}</option>
                {state.frame.targets.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {!controls.canAnnotate && controls.followupProjectSlug && selected ? (
            <Link
              href={`/product/projects/${encodeURIComponent(controls.followupProjectSlug)}/new?basedOn=${item.revisionId}&target=${selected.id}`}
              prefetch={false}
              className="mt-2 inline-block text-xs font-semibold text-ink underline"
            >
              {t("followup")}
            </Link>
          ) : null}
          {controls.canAnnotate && selected ? (
            <form
              className="mt-2 grid gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <label className="grid gap-1 text-xs text-mute">
                {t("feedbackOn", { target: selected.label })}
                <textarea
                  value={
                    controls.draft?.targetId === selected.id
                      ? controls.draft.comment
                      : ""
                  }
                  maxLength={4000}
                  onChange={(event) => {
                    const next = {
                      targetId: selected.id,
                      intentKey: crypto.randomUUID(),
                      comment: event.target.value,
                    };
                    retainedDraft.current = next;
                    controls.onDraft(next);
                  }}
                  className="rounded border border-line bg-paper p-2 text-sm text-ink"
                />
              </label>
              <button
                type="submit"
                disabled={
                  sending ||
                  controls.draft?.targetId !== selected.id ||
                  !controls.draft?.comment.trim()
                }
                className="justify-self-end rounded bg-ivory px-3 py-1 text-xs font-semibold disabled:opacity-50"
              >
                {t(sending ? "sendingFeedback" : "sendFeedback")}
              </button>
              {notice ? (
                <p
                  role={notice === "accepted" ? "status" : "alert"}
                  className="text-xs text-mute"
                >
                  {t(
                    notice === "accepted"
                      ? "feedbackAccepted"
                      : notice === "superseded"
                        ? "feedbackSuperseded"
                        : "feedbackFailed",
                  )}
                </p>
              ) : null}
            </form>
          ) : null}
        </>
      ) : null}
    </aside>
  );
}

export function ResultWorkspace({
  children,
  links,
  runId,
  handoff,
  canShare = false,
  canAnnotate = false,
  followupProjectSlug,
}: {
  children: ReactNode;
  links: readonly ProductArtifactLink[];
  runId: string;
  handoff?: HandoffContext;
  canShare?: boolean;
  canAnnotate?: boolean;
  followupProjectSlug?: string;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const [drafts, setDrafts] = useState<
    Record<string, FeedbackDraft | undefined>
  >({});
  const requested = useSearchParams().get("artifact");
  const [selection, setSelection] = useState<string | null | undefined>(
    undefined,
  );
  const initiator = useRef<HTMLButtonElement | null>(null);
  const list = useRef<HTMLDetailsElement>(null);
  const [addressed, setAddressed] = useState<{
    id: string;
    link: ProductArtifactLink | null;
  } | null>(null);
  const currentId = selection === undefined ? requested : selection;
  const item =
    links.find((link) => link.revisionId === currentId) ??
    (addressed?.id === currentId ? (addressed.link ?? undefined) : undefined);
  const missing = Boolean(currentId && addressed?.id === currentId && !item);

  useEffect(() => {
    if (!currentId || links.some((link) => link.revisionId === currentId))
      return;
    let current = true;
    const id = currentId;
    void lookupPinnedArtifact(runId, id)
      .then((link) => {
        if (current) setAddressed({ id, link });
      })
      .catch(() => {
        if (current) setAddressed({ id, link: null });
      });
    return () => {
      current = false;
    };
  }, [links, currentId, runId]);

  function close(): void {
    setSelection(null);
    requestAnimationFrame(() => {
      if (list.current) list.current.open = true;
      if (initiator.current) initiator.current.focus();
      else list.current?.querySelector("summary")?.focus();
    });
  }

  return (
    <div
      className={clsx(
        "grid min-w-0 gap-3",
        item && "lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]",
      )}
    >
      <div className={clsx("min-w-0", item && "hidden lg:block")}>
        {canShare ? <ShareResult runId={runId} /> : null}
        {handoff?.discussion && !item ? (
          <TaskHandoff context={handoff} />
        ) : null}
        {links.length ? (
          <details
            ref={list}
            className="mb-2 rounded-md border border-line bg-paper p-2 text-xs"
          >
            <summary className="cursor-pointer font-semibold">
              {t("preview")}
            </summary>
            <ul className="mt-1 grid gap-1">
              {links.map((link) => (
                <li key={link.revisionId}>
                  <button
                    className="hover:underline"
                    type="button"
                    onClick={(event) => {
                      initiator.current = event.currentTarget;
                      setSelection(link.revisionId);
                    }}
                  >
                    {link.title} · v{link.number}
                  </button>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
        {missing ? (
          <p role="alert" className="pb-2 text-sm text-mute">
            {t("previewGone")}
          </p>
        ) : null}
        <ProductArtifactSelection.Provider
          value={(id, element) => {
            initiator.current = element;
            setSelection(id);
          }}
        >
          {children}
        </ProductArtifactSelection.Provider>
      </div>
      {item ? (
        <ArtifactPreview
          item={item}
          key={item.revisionId}
          runId={runId}
          close={close}
          canShare={canShare}
          handoff={handoff}
          controls={{
            canAnnotate,
            followupProjectSlug,
            draft: drafts[item.revisionId],
            onDraft: (next) =>
              setDrafts((previous) => ({
                ...previous,
                [item.revisionId]: next,
              })),
          }}
        />
      ) : null}
    </div>
  );
}
