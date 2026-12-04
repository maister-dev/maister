"use client";

import type { ReactElement, ReactNode } from "react";
import type { ProductArtifactLink } from "@/lib/product-workspace/artifact-read";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import { ProductArtifactSelection } from "./artifact-selection";
import { ShareResult } from "./share-result";
import { TaskHandoff, type HandoffContext } from "./task-handoff";

import { TextareaField } from "@/components/ui/text-field";
import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import { RunMediaGallery } from "@/components/workbench/run-media-gallery";
import {
  ARTIFACT_PREVIEW_MAX_BYTES,
  ARTIFACT_PREVIEW_TRUNCATED_HEADER,
} from "@/lib/http/artifact-preview";
import {
  buildStaticPreview,
  type PreviewTarget,
} from "@/lib/product-workspace/static-preview";
import { submitProductFeedback } from "@/lib/product-workspace/feedback-actions";
import { notifyBrowserSearchChange, useBrowserSearch } from "@/lib/use-browser-search";
import { lookupPinnedArtifact } from "@/lib/product-workspace/actions";

type LoadedFrame = {
  document: string;
  targets: PreviewTarget[];
  channel: string;
};
type PayloadState =
  | { kind: "loading" }
  | { kind: "error"; http?: number }
  | { kind: "ready"; frame: LoadedFrame };

type FeedbackDraft = {
  comment: string;
  intentKey: string;
  targetId: string | null;
};
type FeedbackDraftUpdate = (
  previous: FeedbackDraft | undefined,
) => FeedbackDraft | undefined;
type PreviewControls = {
  canAnnotate: boolean;
  followupProjectSlug?: string;
  draft?: FeedbackDraft;
  updateDraft: (update: FeedbackDraftUpdate) => void;
};

function ArtifactPreview({
  item,
  runId,
  close,
  controls,
}: {
  item: ProductArtifactLink;
  runId: string;
  close: () => void;
  controls: PreviewControls;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const iframe = useRef<HTMLIFrameElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const preview = useRef<HTMLElement>(null);
  const [state, setState] = useState<PayloadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<
    "accepted" | "superseded" | "busy" | "failed" | null
  >(null);
  const selected =
    state.kind === "ready"
      ? state.frame.targets.find(({ id }) => id === controls.draft?.targetId)
      : undefined;

  function choose(next: PreviewTarget | null): void {
    setNotice(null);
    const intentKey = crypto.randomUUID();
    const targetId = next?.id ?? null;

    controls.updateDraft((previous) =>
      (previous?.targetId ?? null) === targetId
        ? previous
        : { targetId, comment: previous?.comment ?? "", intentKey },
    );
  }
  const choosePointerTarget = useEffectEvent((next: PreviewTarget) =>
    choose(next),
  );

  async function send(): Promise<void> {
    const intent = controls.draft;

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
      if (result.state === "accepted") {
        const intentKey = crypto.randomUUID();

        controls.updateDraft((current) =>
          current === intent ? { ...intent, comment: "", intentKey } : current,
        );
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

      if (selected) choosePointerTarget(selected);
    }
    window.addEventListener("message", selection);

    return () => window.removeEventListener("message", selection);
  }, [state]);

  return (
    <aside
      ref={preview}
      aria-label={t("preview")}
      className="min-w-0 rounded-lg border border-line bg-paper p-3"
    >
      <header className="mb-2 flex items-center justify-between gap-2">
        <h2 className="truncate text-sm font-semibold">
          {item.title} · v{item.number}
        </h2>
        <Button
          ref={closeButton}
          className="shrink-0 text-xs text-mute"
          size="sm"
          type="button"
          variant="ghost"
          onClick={close}
        >
          {t("closePreview")}
        </Button>
      </header>
      {state.kind === "loading" ? (
        <p className="text-sm text-mute" role="status">
          {t("previewLoading")}
        </p>
      ) : null}
      {state.kind === "error" ? (
        <div className="text-sm text-mute" role="alert">
          {t(
            state.http === 403 || state.http === 401 || state.http === 409
              ? "previewDenied"
              : state.http === 410 || state.http === 404
                ? "previewGone"
                : state.http === 503
                  ? "previewHostUnavailable"
                  : "previewFailed",
          )}{" "}
          <Button
            className="font-semibold"
            size="sm"
            type="button"
            variant="ghost"
            onClick={() => {
              setState({ kind: "loading" });
              setAttempt((value) => value + 1);
            }}
          >
            {t("retry")}
          </Button>
        </div>
      ) : null}
      {state.kind === "ready" ? (
        <>
          <iframe
            ref={iframe}
            className="h-[min(65vh,720px)] w-full rounded-md border border-line bg-white"
            sandbox="allow-scripts"
            srcDoc={state.frame.document}
            title={item.title}
          />
          {state.frame.targets.length ? (
            <SelectField
              className="mt-2"
              label={t("previewElement")}
              options={state.frame.targets.map(({ id, label }) => ({
                value: id,
                label,
              }))}
              placeholder={t("chooseElement")}
              size="sm"
              value={selected?.id ?? ""}
              onChange={(key) =>
                choose(state.frame.targets.find(({ id }) => id === key) ?? null)
              }
            />
          ) : null}
          {!controls.canAnnotate && controls.followupProjectSlug && selected ? (
            <Link
              className="mt-2 inline-block text-xs font-semibold text-ink underline"
              href={`/product/projects/${encodeURIComponent(controls.followupProjectSlug)}/new?basedOn=${item.revisionId}&target=${selected.id}`}
              prefetch={false}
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
              <TextareaField
                label={t("feedbackOn", { target: selected.label })}
                maxLength={4000}
                value={controls.draft?.comment ?? ""}
                onChange={(comment) => {
                  const intentKey = crypto.randomUUID();

                  controls.updateDraft((previous) =>
                    previous?.comment === comment
                      ? previous
                      : {
                          targetId: previous?.targetId ?? selected.id,
                          intentKey,
                          comment,
                        },
                  );
                }}
              />
              <Button
                className="justify-self-end rounded bg-ivory px-3 py-1 text-xs font-semibold disabled:opacity-50"
                isDisabled={
                  sending ||
                  controls.draft?.targetId !== selected.id ||
                  !controls.draft?.comment.trim()
                }
                size="sm"
                type="submit"
                variant="ghost"
              >
                {t(sending ? "sendingFeedback" : "sendFeedback")}
              </Button>
              {notice ? (
                <p
                  className="text-xs text-mute"
                  role={notice === "accepted" ? "status" : "alert"}
                >
                  {t(
                    notice === "accepted"
                      ? "feedbackAccepted"
                      : notice === "superseded"
                        ? "feedbackSuperseded"
                        : notice === "busy"
                          ? "feedbackBusy"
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
  canSendImageFeedback = false,
  followupProjectSlug,
  linkedMediaRunId,
}: {
  children: ReactNode;
  links: readonly ProductArtifactLink[];
  runId: string;
  handoff?: HandoffContext;
  canShare?: boolean;
  canAnnotate?: boolean;
  canSendImageFeedback?: boolean;
  followupProjectSlug?: string;
  linkedMediaRunId?: string;
}): ReactElement {
  const t = useTranslations("productWorkspace");
  const [drafts, setDrafts] = useState<
    Record<string, FeedbackDraft | undefined>
  >({});
  const currentId = new URLSearchParams(useBrowserSearch()).get("artifact");
  const initiator = useRef<HTMLElement | null>(null);
  const list = useRef<HTMLDetailsElement>(null);
  const [addressed, setAddressed] = useState<{
    id: string;
    link: ProductArtifactLink | null;
  } | null>(null);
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

  function selectRevision(id: string | null): void {
    const url = new URL(window.location.href);

    if (id) url.searchParams.set("artifact", id);
    else url.searchParams.delete("artifact");
    window.history.replaceState(null, "", url);
    notifyBrowserSearchChange();
  }

  function close(): void {
    selectRevision(null);
    requestAnimationFrame(() => {
      if (list.current) list.current.open = true;
      if (initiator.current) initiator.current.focus();
      else list.current?.querySelector("summary")?.focus();
    });
  }

  return (
    <div className="grid min-w-0 gap-3">
      <RunMediaGallery key={runId} runId={runId} feedback={canSendImageFeedback ? { kind: "scratch", runId } : undefined} />
      {linkedMediaRunId && linkedMediaRunId !== runId ? (
        <RunMediaGallery key={linkedMediaRunId} runId={linkedMediaRunId} feedback={canSendImageFeedback ? { kind: "scratch", runId } : undefined} linked />
      ) : null}
      {canShare || links.length || (handoff && (item || handoff.discussion)) ? (
        <div className="flex flex-wrap items-start gap-2">
          {canShare ? (
            <ShareResult
              key={`${runId}:${item?.revisionId ?? ""}`}
              revisionId={item?.revisionId}
              runId={runId}
            />
          ) : null}
          {handoff && (handoff.discussion || item) ? (
            <TaskHandoff context={handoff} selected={item} />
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
                    <Button
                      className="hover:underline"
                      size="sm"
                      type="button"
                      variant="ghost"
                      onClick={(event) => {
                        if (event.currentTarget instanceof HTMLElement)
                          initiator.current = event.currentTarget;
                        selectRevision(link.revisionId);
                      }}
                    >
                      {link.title} · v{link.number}
                    </Button>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
      <div
        className={clsx(
          "grid min-w-0 gap-3",
          item && "lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]",
        )}
      >
        <div className={clsx("min-w-0", item && "hidden lg:block")}>
          {missing ? (
            <p className="pb-2 text-sm text-mute" role="alert">
              {t("previewGone")}
            </p>
          ) : null}
          <ProductArtifactSelection.Provider
            value={(id, element) => {
              initiator.current = element;
              selectRevision(id);
            }}
          >
            {children}
          </ProductArtifactSelection.Provider>
        </div>
        {item ? (
          <ArtifactPreview
            key={item.revisionId}
            close={close}
            controls={{
              canAnnotate,
              followupProjectSlug,
              draft: drafts[item.revisionId],
              updateDraft: (update) =>
                setDrafts((previous) => {
                  const current = previous[item.revisionId];
                  const next = update(current);

                  return next === current
                    ? previous
                    : { ...previous, [item.revisionId]: next };
                }),
            }}
            item={item}
            runId={runId}
          />
        ) : null}
      </div>
    </div>
  );
}
