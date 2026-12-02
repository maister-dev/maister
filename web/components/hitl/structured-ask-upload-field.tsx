"use client";

import type { ClipboardEvent, DragEvent, ReactElement } from "react";

import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";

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
});
type Draft = z.infer<typeof draftSchema>;
type FileAnswer = { attachmentId: string };

async function requireDraft(response: Response): Promise<Draft> {
  if (!response.ok) throw new Error(String(response.status));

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
      else reject(new Error(String(request.status)));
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
  const [draft, setDraft] = useState<Draft | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState(false);
  const applyDraft = useEffectEvent((next: Draft) => {
    setDraft(next);
    onAnswer(
      next.state === "sealed" && next.attachmentId
        ? { attachmentId: next.attachmentId }
        : undefined,
    );
    onPending(next.state === "uploading");
  });

  useEffect(() => {
    const controller = new AbortController();
    if (!disabled)
      void fetch(url, { signal: controller.signal })
        .then(requireDraft)
        .then((next) => applyDraft(next))
        .catch(() => {
          if (!controller.signal.aborted) setError(true);
        });

    return () => controller.abort();
  }, [url, disabled]);

  useEffect(() => {
    if (disabled || busy || !refreshVersion || draft?.state !== "uploading")
      return;
    const controller = new AbortController();
    void fetch(`${url}?settle=1`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(requireDraft)
      .then((next) => {
        if (!controller.signal.aborted && next.state !== "uploading")
          applyDraft(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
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
    onPending(next.state === "uploading");
  }

  async function refresh(): Promise<Draft> {
    const current = await requireDraft(await fetch(url));
    choose(current);

    return current;
  }

  async function start(candidate: File): Promise<void> {
    if (disabled || busy) return;
    setFile(candidate);
    setProgress(0);
    setError(false);
    setBusy(true);
    onPending(true);
    let pending = false;
    try {
      if (candidate.size > 8 * 1024 * 1024)
        throw new Error("Upload exceeds the file limit");
      const current = await refresh();
      if (retry.current?.file !== candidate)
        retry.current = {
          file: candidate,
          key: crypto.randomUUID(),
          version: current.draftVersion,
        };
      const { key, version } = retry.current;
      onPending(true);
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
      choose(reserved);
      onPending(true);
      const ready = await transferFile(
        `${url}/${encodeURIComponent(reserved.uploadId)}/content`,
        candidate,
        btoa(String.fromCharCode(...sha256)),
        setProgress,
      );
      choose(ready);
      pending = ready.state === "uploading";
    } catch {
      setError(true);
    } finally {
      setBusy(false);
      onPending(pending);
    }
  }

  async function remove(): Promise<void> {
    if (!draft?.uploadId || busy || disabled) return;
    setBusy(true);
    setError(false);
    try {
      const response = await fetch(
        `${url}/${encodeURIComponent(draft.uploadId)}?expectedDraftVersion=${draft.draftVersion}`,
        { method: "DELETE" },
      );
      if (!response.ok) throw new Error(String(response.status));
      setFile(null);
      retry.current = null;
      await refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  function receive(
    event: ClipboardEvent<HTMLDivElement> | DragEvent<HTMLDivElement>,
    incoming: FileList,
  ): void {
    const candidate = incoming[0];
    if (!candidate || disabled || busy) return;
    event.preventDefault();
    void start(candidate);
  }

  return (
    <div
      className="grid gap-2 rounded-lg border border-line bg-paper p-3"
      tabIndex={disabled ? -1 : 0}
      role="group"
      aria-labelledby={`${inputId}-label`}
      onDragOver={(event) => {
        if (!disabled && event.dataTransfer.types.includes("Files"))
          event.preventDefault();
      }}
      onDrop={(event) => receive(event, event.dataTransfer.files)}
      onPaste={(event) => receive(event, event.clipboardData.files)}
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
        disabled={disabled || busy}
        aria-labelledby={`${inputId}-label`}
        accept={image ? "image/png,image/jpeg" : undefined}
        onChange={(event) => {
          const selected = event.target.files?.[0];
          event.target.value = "";
          if (selected) void start(selected);
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled || busy}
          onClick={() => fileInput.current?.click()}
        >
          {t("pickFile")}
        </Button>
        {draft?.uploadId ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={disabled || busy}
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
            disabled={disabled || busy}
            onClick={() => void start(file)}
          >
            {t("retryFile")}
          </Button>
        ) : null}
        {draft?.state === "uploading" && !busy ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void refresh().catch(() => setError(true))}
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
      {draft?.state === "sealed" ? (
        <span role="status" className="break-all text-sm text-ink-2">
          {file?.name ?? t("fileReady")}
        </span>
      ) : null}
      {error ? (
        <span role="alert" className="text-sm text-danger">
          {t("uploadFailed")}
        </span>
      ) : null}
    </div>
  );
}
