"use client";

import type { ClipboardEvent, DragEvent, ReactElement } from "react";

import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import {
  extractClipboardImageFiles,
  logPasteDebug,
  normalizePastedImageFiles,
} from "@/lib/attachments/clipboard-images";

const draftSchema = z.strictObject({
  uploadId: z.string().nullable(),
  draftVersion: z.number().int().nonnegative(),
  state: z.enum([
    "empty",
    "reserved",
    "uploading",
    "sealed",
    "claimed",
    "released",
    "superseded",
    "expired",
  ]),
  attachmentId: z.string().optional(),
  statusPath: z.string().optional(),
  contentPath: z.string().optional(),
});
type Draft = z.infer<typeof draftSchema>;
type FileAnswer = { attachmentId: string };
const refusalSchema = z.object({ details: z.object({ reason: z.string() }).optional() });

class DraftRequestError extends Error {
  constructor(status: number, readonly reason: string | undefined) {
    super(`The upload request returned ${status}`);
  }
}

function draftRefusal(status: number, body: unknown): DraftRequestError {
  const refusal = refusalSchema.safeParse(body);
  return new DraftRequestError(status, refusal.success ? refusal.data.details?.reason : undefined);
}

function hasUnresolvedStage(draft: Draft): boolean {
  return draft.uploadId !== null && draft.state !== "sealed" && draft.state !== "claimed";
}

async function requireDraft(response: Response): Promise<Draft> {
  if (!response.ok) throw draftRefusal(response.status, await response.json().catch(() => undefined));

  return draftSchema.parse(await response.json());
}

function transferFile(
  url: string,
  file: File,
  digest: string,
  progress: (percent: number) => void,
): Promise<Draft> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.setRequestHeader("Content-Digest", `sha-256=:${digest}:`);
    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable)
        progress(Math.round((event.loaded * 100) / event.total));
    });
    request.addEventListener("load", () => {
      const parsed = draftSchema.safeParse(request.response);
      if (request.status >= 200 && request.status < 300 && parsed.success)
        resolve(parsed.data);
      else reject(draftRefusal(request.status, request.response));
    });
    request.addEventListener("error", () =>
      reject(new Error("Upload transport failed")),
    );
    request.addEventListener("abort", () =>
      reject(new Error("Upload interrupted")),
    );
    request.responseType = "json";
    request.send(file);
  });
}

export function StructuredAskUploadField({
  label,
  image,
  required,
  disabled,
  url,
  refreshVersion,
  onAnswer,
  onPending,
}: Readonly<{
  label: string;
  image: boolean;
  required: boolean;
  disabled: boolean;
  url: string;
  refreshVersion?: number;
  onAnswer: (answer: FileAnswer | undefined) => void;
  onPending: (pending: boolean) => void;
}>): ReactElement {
  const t = useTranslations("structuredAsk");
  const inputId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const retry = useRef<{ file: File; key: string; version: number } | null>(
    null,
  );
  const actionRevision = useRef(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [selection, setSelection] = useState<{ uploadId: string; file: File } | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  function updateFile(nextFile: File | null): void {
    setFile(nextFile);
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    if (nextFile && nextFile.type.startsWith("image/")) {
      const nextUrl = URL.createObjectURL(nextFile);

      previewUrlRef.current = nextUrl;
      setPreviewUrl(nextUrl);
    } else {
      setPreviewUrl(null);
    }
  }

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
    };
  }, []);
  const applyDraft = useEffectEvent((next: Draft) => {
    const pending = reconcile(next);
    setError(pending && next.state !== "reserved" && next.state !== "uploading");
  });
  const markPending = useEffectEvent(() => onPending(true));

  useEffect(() => {
    if (disabled) return;
    const controller = new AbortController();
    const revision = actionRevision.current;
    const isCurrent = () => !controller.signal.aborted && actionRevision.current === revision;
    markPending();
    void fetch(url, { cache: "no-store", signal: controller.signal })
      .then(requireDraft)
      .then((next) => {
        if (isCurrent()) applyDraft(next);
      })
      .catch(() => {
        if (isCurrent()) setError(true);
      });

    return () => controller.abort();
  }, [url, disabled]);

  useEffect(() => {
    if (disabled || busy || !refreshVersion || draft?.state !== "uploading")
      return;
    const controller = new AbortController();
    const revision = actionRevision.current;
    const isCurrent = () => !controller.signal.aborted && actionRevision.current === revision;
    void fetch(`${url}?settle=1`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(requireDraft)
      .then((next) => {
        if (isCurrent() && next.state !== "uploading") {
          applyDraft(next);
        }
      })
      .catch(() => {
        if (isCurrent()) setError(true);
      });

    return () => controller.abort();
  }, [busy, disabled, draft?.state, refreshVersion, url]);

  function choose(next: Draft): void {
    setDraft(next);
    onAnswer(
      next.state === "sealed" && next.attachmentId
        ? { attachmentId: next.attachmentId }
        : undefined,
    );
  }

  function reconcile(next: Draft): boolean {
    const unmatched = file !== null &&
      (selection?.file !== file || selection.uploadId !== next.uploadId);
    if (unmatched) {
      setDraft(next);
      onAnswer(undefined);
    } else {
      choose(next);
    }
    const pending = unmatched || hasUnresolvedStage(next);
    onPending(pending);
    return pending;
  }

  async function refresh(draftUrl = url): Promise<Draft> {
    const current = await requireDraft(await fetch(draftUrl, { cache: "no-store" }));
    choose(current);

    return current;
  }

  async function start(candidate: File): Promise<void> {
    if (disabledRef.current || busyRef.current) return;
    actionRevision.current++;
    updateFile(candidate);
    setProgress(0);
    setError(false);
    setRejectError(false);
    busyRef.current = true;
    setBusy(true);
    onPending(true);
    try {
      if (candidate.size > 8 * 1024 * 1024)
        throw new Error("Upload exceeds the file limit");
      const current = await refresh();
      if (retry.current?.file !== candidate || current.state === "expired")
        retry.current = {
          file: candidate,
          key: crypto.randomUUID(),
          version: current.draftVersion,
        };
      const { key, version } = retry.current;
      const sha256 = new Uint8Array(
        await crypto.subtle.digest("SHA-256", await candidate.arrayBuffer()),
      );
      const reserved = await requireDraft(
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            intentKey: key,
            expectedDraftVersion: version,
            name: candidate.name || "attachment",
            byteSize: candidate.size,
            sha256: Array.from(sha256, (value) =>
              value.toString(16).padStart(2, "0"),
            ).join(""),
            declaredMediaType: candidate.type || "application/octet-stream",
          }),
        }),
      );
      if (!reserved.uploadId) throw new Error("Upload reservation is missing");
      if (reserved.state === "expired") {
        retry.current = null;
        throw new Error("Upload reservation expired");
      }
      setSelection({ uploadId: reserved.uploadId, file: candidate });
      choose(reserved);
      const ready = await transferFile(
        `${url}/${encodeURIComponent(reserved.uploadId)}/content`,
        candidate,
        btoa(String.fromCharCode(...sha256)),
        setProgress,
      );
      choose(ready);
      onPending(hasUnresolvedStage(ready));
    } catch (failure) {
      if (
        failure instanceof DraftRequestError &&
        (failure.reason === "stale_draft" || failure.reason === "stage_expired")
      )
        retry.current = null;
      setError(true);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (busyRef.current || disabledRef.current || normalizingRef.current) return;
    actionRevision.current++;
    busyRef.current = true;
    setBusy(true);
    setError(false);
    setRejectError(false);
    onPending(true);
    try {
      if (draft?.uploadId) {
        const response = await fetch(
          `${url}/${encodeURIComponent(draft.uploadId)}?expectedDraftVersion=${draft.draftVersion}`,
          { method: "DELETE" },
        );
        if (!response.ok) throw draftRefusal(response.status, await response.json().catch(() => undefined));
      }
      const current = await refresh();
      if (current.uploadId) {
        setSelection(null);
        setError(true);
        return;
      }
      updateFile(null);
      setSelection(null);
      retry.current = null;
      onPending(false);
    } catch (failure) {
      if (failure instanceof DraftRequestError && failure.reason === "stale_draft") {
        retry.current = null;
        setSelection(null);
      }
      setError(true);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function checkUpload(): Promise<void> {
    if (busyRef.current || disabledRef.current || normalizingRef.current) return;
    actionRevision.current++;
    busyRef.current = true;
    setBusy(true);
    setRejectError(false);
    onPending(true);
    try {
      const current = await requireDraft(await fetch(`${url}?settle=1`, { cache: "no-store" }));
      setError(reconcile(current));
    } catch {
      setError(true);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const [isDragging, setIsDragging] = useState(false);
  const [normalizing, setNormalizing] = useState(false);
  const [rejectError, setRejectError] = useState(false);
  const mountedRef = useRef(true);
  const normalizingRef = useRef(false);
  const disabledRef = useRef(disabled);
  const busyRef = useRef(busy);
  const controlsBusy = busy || normalizing;
  const dragDisabled = disabled || busy || normalizing;
  const [prevDragDisabled, setPrevDragDisabled] = useState(dragDisabled);

  if (prevDragDisabled !== dragDisabled) {
    setPrevDragDisabled(dragDisabled);
    if (dragDisabled) setIsDragging(false);
  }

  disabledRef.current = disabled;
  busyRef.current = busy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function receiveCandidate(candidate: File): void {
    if (disabledRef.current || busyRef.current || normalizingRef.current) return;
    normalizingRef.current = true;
    setNormalizing(true);
    setRejectError(false);
    const startRevision = actionRevision.current;

    void (async () => {
      let prepared = candidate;
      let readyToUpload = false;

      try {
        const shouldNormalize =
          image || (!prepared.name.trim() && prepared.type.startsWith("image/"));

        if (shouldNormalize) {
          const normalized = await normalizePastedImageFiles([prepared], [], {
            maxFiles: 1,
            maxFileBytes: 8 * 1024 * 1024,
            maxTotalBytes: 8 * 1024 * 1024,
            allowedMimeTypes: image ? ["image/png", "image/jpeg"] : null,
          });

          if (
            !mountedRef.current ||
            disabledRef.current ||
            busyRef.current ||
            actionRevision.current !== startRevision
          ) {
            return;
          }
          if (normalized.accepted.length === 0) {
            setRejectError(true);

            return;
          }
          prepared = normalized.accepted[0]!;
        }
        if (
          !mountedRef.current ||
          disabledRef.current ||
          busyRef.current ||
          actionRevision.current !== startRevision
        ) {
          return;
        }
        readyToUpload = true;
      } finally {
        normalizingRef.current = false;
        if (mountedRef.current) setNormalizing(false);
      }

      if (readyToUpload) {
        await start(prepared);
      }
    })();
  }

  function receive(
    event: ClipboardEvent<HTMLDivElement> | DragEvent<HTMLDivElement>,
    incoming: readonly File[] | FileList,
  ): void {
    setIsDragging(false);
    // Always prevent default on file drops so dropping while busy/disabled never navigates the tab.
    if (event.type === "drop") {
      event.preventDefault();
    }
    const candidate = incoming[0];
    if (
      !candidate ||
      disabledRef.current ||
      busyRef.current ||
      normalizingRef.current
    ) {
      return;
    }
    event.preventDefault();
    receiveCandidate(candidate);
  }

  function handlePaste(event: ClipboardEvent<HTMLDivElement>): void {
    const filesFromData = event.clipboardData?.files;

    if (filesFromData && filesFromData.length > 0) {
      receive(event, filesFromData);

      return;
    }
    const itemsImages = extractClipboardImageFiles(event.clipboardData);

    if (itemsImages.length > 0) {
      logPasteDebug(
        "StructuredAskUploadField",
        "debug",
        "extracted pasted image via clipboardData.items fallback",
        { count: itemsImages.length },
      );
      receive(event, itemsImages);
    }
  }

  return (
    <div
      className={`grid gap-2 rounded-lg border border-line bg-paper p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber${isDragging ? " ring-2 ring-inset ring-amber-line" : ""}`}
      tabIndex={disabled ? -1 : 0}
      role="group"
      aria-labelledby={`${inputId}-label`}
      onDragLeave={(event) => {
        const related = event.relatedTarget;
        if (related instanceof Node && event.currentTarget.contains(related)) {
          return;
        }
        setIsDragging(false);
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          if (!disabled && !controlsBusy) {
            setIsDragging(true);
          }
        }
      }}
      onDrop={(event) => receive(event, event.dataTransfer.files)}
      onPaste={handlePaste}
    >
      <div id={`${inputId}-label`} className="text-sm font-medium text-ink">
        {label}
        {required ? ` (${t("uploadRequired")})` : null}
      </div>
      <input
        id={inputId}
        ref={fileInput}
        type="file"
        className="sr-only"
        tabIndex={-1}
        disabled={disabled || controlsBusy}
        aria-labelledby={`${inputId}-label`}
        accept={image ? "image/png,image/jpeg,image/webp" : undefined}
        onChange={(event) => {
          const selected = event.target.files?.[0];
          event.target.value = "";
          if (selected) receiveCandidate(selected);
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled || controlsBusy}
          onClick={() => fileInput.current?.click()}
        >
          {t("pickFile")}
        </Button>
        {draft?.uploadId || (error && file) ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled || controlsBusy}
            onClick={() => void remove()}
          >
            {t("removeFile")}
          </Button>
        ) : null}
        {error && file ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled || controlsBusy}
            onClick={() => void start(file)}
          >
            {t("retryFile")}
          </Button>
        ) : null}
        {(draft?.state === "uploading" || error) && !controlsBusy ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled}
            onClick={() => void checkUpload()}
          >
            {t("checkUpload")}
          </Button>
        ) : null}
      </div>
      {!disabled ? (
        <span className="text-sm text-mute">{t("dropOrPaste")}</span>
      ) : null}
      {busy ? (
        <progress
          className="w-full"
          value={progress}
          max={100}
          aria-label={t("uploadProgress")}
        />
      ) : null}
      {previewUrl ? (
        <img
          alt={file?.name || label}
          className="h-16 w-16 rounded border border-line object-cover"
          data-testid="structured-ask-upload-preview"
          src={previewUrl}
        />
      ) : null}
      {draft?.state === "sealed" ? (
        <span role="status" className="break-all text-sm text-ink-2">
          {selection?.uploadId === draft.uploadId && selection.file.name ? selection.file.name : t("fileReady")}
        </span>
      ) : null}
      {error || rejectError ? (
        <span role="alert" className="text-sm text-danger">
          {t("uploadFailed")}
        </span>
      ) : null}
    </div>
  );
}
