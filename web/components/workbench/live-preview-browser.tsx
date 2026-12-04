"use client";

import type { MouseEvent, ReactElement } from "react";
import type { LivePreviewInput } from "@/lib/product-workspace/live-preview-browser";
import type { AttachLivePreviewCapture } from "@/lib/product-workspace/live-preview-draft";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";

const frameSchema = z.object({
  frameId: z.guid(), path: z.string(), viewport: z.object({ width: z.number(), height: z.number() }),
});
const openedSchema = frameSchema.extend({ sessionId: z.guid() });
const staleInputSchema = z.object({
  details: z.object({ reason: z.literal("stale_live_preview_frame") }),
  frame: frameSchema,
});
type Frame = z.infer<typeof frameSchema>;

export function LivePreviewBrowser({ runId, leaseId, onAttachCapture }: Readonly<{
  runId: string;
  leaseId: string;
  onAttachCapture?: AttachLivePreviewCapture;
}>): ReactElement {
  const t = useTranslations("livePreview");
  const endpoint = `/api/runs/${encodeURIComponent(runId)}/live-previews/${encodeURIComponent(leaseId)}`;
  const [sessionId, setSessionId] = useState<string>();
  const [frame, setFrame] = useState<Frame>();
  const [shown, setShown] = useState<Frame>();
  const [error, setError] = useState<string>();
  const [path, setPath] = useState("/");
  const [text, setText] = useState("");
  const [viewportMode, setViewportMode] = useState("desktop");
  const [customViewport, setCustomViewport] = useState({ width: "1024", height: "640" });
  const [draft, setDraft] = useState<{ url: string; file: File; receipt: string }>();
  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<string>();
  const [feedback, setFeedback] = useState<string>();
  const wheelAt = useRef(0);

  useEffect(() => {
    let closed = false;
    let opened: string | undefined;
    async function open() {
      try {
        const response = await fetch(endpoint, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "open" }),
        });
        if (!response.ok) throw new Error("Preview browser unavailable");
        const initial = openedSchema.parse(await response.json());
        opened = initial.sessionId;
        if (closed) {
          await fetch(`${endpoint}?sessionId=${opened}`, { method: "DELETE" });
          return;
        }
        setSessionId(initial.sessionId);
        setFrame(initial);
      } catch {
        if (!closed) setError(t("unavailable"));
      }
    }
    void open();
    return () => {
      closed = true;
      if (opened) void fetch(`${endpoint}?sessionId=${opened}`, { method: "DELETE" }).catch(() => undefined);
    };
  }, [endpoint, t]);

  useEffect(() => {
    if (!sessionId) return;
    const stream = new EventSource(`${endpoint}?events=1&sessionId=${sessionId}`);
    stream.onmessage = (event: MessageEvent<string>) => {
      const update = frameSchema.safeParse(JSON.parse(event.data));
      if (update.success) setFrame(update.data);
    };
    stream.onerror = () => {
      stream.close();
      setSessionId(undefined);
      setFrame(undefined);
      setShown(undefined);
      setLogs(undefined);
      setError(t("unavailable"));
    };
    return () => stream.close();
  }, [endpoint, sessionId, t]);

  useEffect(() => () => { if (draft) URL.revokeObjectURL(draft.url); }, [draft]);

  function frameUrl(id: string): string {
    return `${endpoint}?${new URLSearchParams({ sessionId: sessionId ?? "", frame: id })}`;
  }

  async function input(action: LivePreviewInput): Promise<boolean> {
    if (!sessionId || busy) return false;
    const sentFrameId = frame?.frameId;
    const applyFrame = (update: Frame) => setFrame((current) => current?.frameId === sentFrameId ? update : current);
    setBusy(true);
    setError(undefined);
    try {
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "input", sessionId, action }),
      });
      if (response.status === 409) {
        const stale = staleInputSchema.safeParse(await response.json());
        if (stale.success) {
          applyFrame(stale.data.frame);
          setError(t("inputFrameChanged"));
          return false;
        }
      }
      if (!response.ok) throw new Error("Live preview operation was refused");
      const update = frameSchema.parse(await response.json());
      applyFrame(update);
      if (action.type === "navigate") setPath(update.path);
      return true;
    } catch {
      setError(t("unavailable"));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function coordinates(event: MouseEvent<HTMLElement>, viewport: Frame["viewport"]) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(viewport.width - 1, Math.floor((event.clientX - bounds.left) * viewport.width / bounds.width))),
      y: Math.max(0, Math.min(viewport.height - 1, Math.floor((event.clientY - bounds.top) * viewport.height / bounds.height))),
    };
  }

  async function capture() {
    if (!shown || shown.frameId !== frame?.frameId) return;
    setError(undefined);
    setFeedback(undefined);
    try {
      const response = await fetch(frameUrl(shown.frameId) + "&capture=1", { cache: "no-store" });
      const receipt = response.headers.get("X-Maister-Capture-Receipt");
      if (!response.ok || !receipt) throw new Error("The displayed frame expired");
      const bytes = await response.blob();
      if (bytes.size === 0 || bytes.type !== "image/png") throw new Error("The captured PNG is unavailable");
      const file = new File([bytes], `live-preview-${shown.frameId}.png`, { type: "image/png" });
      setDraft({ file, url: URL.createObjectURL(file), receipt });
    } catch {
      setError(t("captureExpired"));
    }
  }

  async function showLogs() {
    setError(undefined);
    try {
      const response = await fetch(`${endpoint}?logs=1`, { cache: "no-store" });
      if (!response.ok) throw new Error("Live preview logs unavailable");
      setLogs(z.object({ text: z.string() }).parse(await response.json()).text);
    } catch {
      setError(t("unavailable"));
    }
  }

  return <div className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid min-w-44 flex-1 gap-1 text-sm">
        {t("path")}
        <input className="rounded border border-line bg-paper px-2 py-1" value={path}
          onChange={(event) => setPath(event.currentTarget.value)}
          onKeyDown={(event) => { if (event.key === "Enter") void input({ type: "navigate", path }); }} />
      </label>
      <Button type="button" size="sm" disabled={!sessionId || busy} onClick={() => void input({ type: "navigate", path })}>{t("go")}</Button>
      <Button type="button" size="sm" variant="secondary" disabled={!sessionId || busy} onClick={() => void input({ type: "refresh" })}>{t("refresh")}</Button>
      <label className="grid gap-1 text-sm">{t("viewport")}
        <select className="rounded border border-line bg-paper px-2 py-1" value={viewportMode}
          disabled={!sessionId || busy}
          onChange={(event) => {
            const value = event.currentTarget.value;
            setViewportMode(value);
            if (value === "custom") return;
            const viewport = value === "phone" ? { width: 390, height: 740 }
              : value === "tablet" ? { width: 768, height: 900 } : { width: 1024, height: 640 };
            void input({ type: "resize", viewport });
          }}>
          <option value="desktop">{t("desktop")}</option><option value="tablet">{t("tablet")}</option>
          <option value="phone">{t("phone")}</option><option value="custom">{t("custom")}</option>
        </select>
      </label>
      {viewportMode === "custom" ? <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault();
        void input({ type: "resize", viewport: { width: Number(customViewport.width), height: Number(customViewport.height) } });
      }}>
        <label className="grid gap-1 text-sm">{t("width")}
          <input required min={320} max={1440} type="number" className="w-24 rounded border border-line bg-paper px-2 py-1"
            value={customViewport.width} onChange={(event) => setCustomViewport({ ...customViewport, width: event.currentTarget.value })} />
        </label>
        <label className="grid gap-1 text-sm">{t("height")}
          <input required min={320} max={1000} type="number" className="w-24 rounded border border-line bg-paper px-2 py-1"
            value={customViewport.height} onChange={(event) => setCustomViewport({ ...customViewport, height: event.currentTarget.value })} />
        </label>
        <Button type="submit" size="sm" disabled={!sessionId || busy}>{t("applyViewport")}</Button>
      </form> : null}
    </div>
    {frame && sessionId ? (
      <button type="button" className="block w-fit max-w-full cursor-crosshair rounded ring-1 ring-line"
        onClick={(event) => {
          if (shown?.frameId !== frame.frameId) return;
          const target = event.detail === 0
            ? { x: Math.floor(shown.viewport.width / 2), y: Math.floor(shown.viewport.height / 2) }
            : coordinates(event, shown.viewport);
          void input({ type: "click", frameId: shown.frameId, ...target });
        }}
        onWheel={(event) => {
          if (shown?.frameId !== frame.frameId || Date.now() - wheelAt.current < 180) return;
          wheelAt.current = Date.now();
          const delta = (value: number) => Math.max(-2000, Math.min(Math.round(value), 2000));
          void input({ type: "scroll", frameId: shown.frameId, ...coordinates(event, shown.viewport),
            deltaX: delta(event.deltaX), deltaY: delta(event.deltaY) });
        }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img key={frame.frameId} className="block max-h-[65dvh] w-auto max-w-full object-contain"
          src={frameUrl(frame.frameId)} alt={t("liveFrame")} onLoad={() => setShown(frame)} />
      </button>
    ) : !error ? <p role="status" className="text-sm text-mute">{t("loading")}</p> : null}
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid flex-1 gap-1 text-sm">{t("appInput")}
        <input className="rounded border border-line bg-paper px-2 py-1" value={text} maxLength={1000}
          onChange={(event) => setText(event.currentTarget.value)} />
      </label>
      <Button type="button" size="sm" disabled={!sessionId || !text || busy}
        onClick={() => void input({ type: "type", text }).then((accepted) => { if (accepted) setText(""); })}>{t("type")}</Button>
      <Button type="button" size="sm" variant="secondary" disabled={!sessionId || busy}
        onClick={() => void input({ type: "key", key: "Tab" })}>{t("nextField")}</Button>
      <Button type="button" size="sm" variant="secondary" disabled={!sessionId || busy}
        onClick={() => void input({ type: "key", key: "Enter" })}>{t("enter")}</Button>
      <Button type="button" size="sm" variant="secondary" disabled={!shown || shown.frameId !== frame?.frameId}
        onClick={() => void capture()}>{t("capture")}</Button>
      <Button type="button" size="sm" variant="secondary" onClick={() => void showLogs()}>{t("logs")}</Button>
    </div>
    {logs !== undefined ? <pre className="max-h-56 overflow-auto whitespace-pre-wrap text-xs">{logs || t("emptyLogs")}</pre> : null}
    {draft ? <div className="grid gap-2 rounded border border-line p-2">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="max-h-56 w-auto max-w-full object-contain" alt={t("capturedFrame")} src={draft.url} />
      <div className="flex flex-wrap gap-2">
        {onAttachCapture ? <Button type="button" size="sm" onClick={() => {
          onAttachCapture(draft.file, draft.receipt);
          setDraft(undefined);
          setFeedback(t("draftAdded"));
        }}>{t("attachDraft")}</Button> : null}
        <Button type="button" size="sm" variant="secondary" onClick={() => setDraft(undefined)}>{t("discardCapture")}</Button>
      </div>
    </div> : null}
    {feedback ? <p role="status" className="text-sm">{feedback}</p> : null}
    {error ? <p role="alert" className="text-sm text-mute">{error}</p> : null}
  </div>;
}
