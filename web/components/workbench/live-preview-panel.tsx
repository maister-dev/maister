"use client";

import type { ReactElement } from "react";
import type { AttachLivePreviewCapture } from "@/lib/product-workspace/live-preview-draft";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { LivePreviewBrowser } from "./live-preview-browser";

const leaseSchema = z.object({
  id: z.guid(), state: z.enum(["starting", "ready", "stopping", "stopped", "failed"]),
});
const catalog = z.object({
  available: z.boolean(), canOperate: z.boolean(),
  profiles: z.array(z.object({ id: z.string(), label: z.string() })),
  leases: z.array(leaseSchema),
});

export function LivePreviewPanel({ runId, onAttachCapture }: Readonly<{
  runId: string;
  onAttachCapture?: AttachLivePreviewCapture;
}>): ReactElement {
  const t = useTranslations("livePreview");
  const endpoint = `/api/runs/${encodeURIComponent(runId)}/live-previews`;
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<z.infer<typeof catalog>>();
  const [lease, setLease] = useState<z.infer<typeof leaseSchema>>();
  const [profile, setProfile] = useState<string>();
  const [show, setShow] = useState(false);
  const [operation, setOperation] = useState<"start" | "stop">();
  const [error, setError] = useState(false);
  const [failedLogs, setFailedLogs] = useState<string>();
  const [revision, setRevision] = useState(0);
  const intent = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void fetch(endpoint, { signal: abort.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Live preview catalog is unavailable");
        return catalog.parse(await response.json());
      })
      .then((value) => {
        if (abort.signal.aborted) return;
        setSnapshot(value);
        setProfile(value.profiles[0]?.id);
        setLease(value.leases[0]);
      })
      .catch(() => { if (!abort.signal.aborted) setError(true); });
    return () => abort.abort();
  }, [endpoint, open, revision]);

  async function start() {
    if (!profile || operation) return;
    setOperation("start");
    setError(false);
    setFailedLogs(undefined);
    try {
      intent.current ??= crypto.randomUUID();
      const response = await fetch(endpoint, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileId: profile, intentKey: intent.current }),
      });
      if (!response.ok) throw new Error("Live preview could not start");
      const current = leaseSchema.parse(await response.json());
      setLease(current);
      setShow(current.state === "ready");
      if (current.state !== "starting") intent.current = undefined;
    } catch {
      setError(true);
      setRevision((current) => current + 1);
    } finally {
      setOperation(undefined);
    }
  }

  async function stop() {
    if (!lease || operation) return;
    setOperation("stop");
    setError(false);
    try {
      const response = await fetch(`${endpoint}/${lease.id}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Preview process retirement has not been confirmed");
      setShow(false);
      setLease({ ...lease, state: "stopped" });
      intent.current = undefined;
    } catch {
      setError(true);
    } finally {
      setOperation(undefined);
    }
  }

  async function readFailureLogs() {
    if (!lease) return;
    try {
      const response = await fetch(`${endpoint}/${lease.id}?logs=1`, { cache: "no-store" });
      if (!response.ok) throw new Error("Preview logs unavailable");
      setFailedLogs(z.object({ text: z.string() }).parse(await response.json()).text);
    } catch {
      setError(true);
    }
  }

  return <details className="min-w-0 rounded border border-line bg-paper p-2"
    onToggle={(event) => { setOpen(event.currentTarget.open); if (!event.currentTarget.open) setShow(false); }}>
    <summary className="cursor-pointer text-sm font-semibold">{t("title")}</summary>
    {open ? <div className="mt-2 grid gap-3">
      {!snapshot && !error ? <p role="status" className="text-sm">{t("loading")}</p> : null}
      {snapshot && !snapshot.available ? <p className="text-sm text-mute">{t("hostingUnavailable")}</p> : null}
      {snapshot?.available ? <>
        {lease ? <p role="status" className="text-sm">{t(`state.${lease.state}`)}</p> : null}
        <div className="flex flex-wrap items-end gap-2">
          {snapshot.canOperate && (!lease || lease.state === "stopped" || lease.state === "failed") ? <>
            <label className="grid gap-1 text-sm">{t("profile")}
              <select className="rounded border border-line bg-paper px-2 py-1" value={profile ?? ""}
                onChange={(event) => { setProfile(event.currentTarget.value); intent.current = undefined; }}>
                {snapshot.profiles.length ? snapshot.profiles.map(({ id, label }) => <option key={id} value={id}>{label}</option>)
                  : <option value="">{t("noProfile")}</option>}
              </select>
            </label>
            <Button type="button" size="sm" disabled={!profile || !!operation} onClick={() => void start()}>{t(operation === "start" ? "starting" : "start")}</Button>
          </> : null}
          {lease?.state === "ready" ? <>
            <Button type="button" size="sm" onClick={() => setShow(!show)}>{t(show ? "close" : "open")}</Button>
            <a className="text-sm text-accent underline" target="_blank" rel="noopener noreferrer"
              href={`/work/runs/${encodeURIComponent(runId)}/live/${lease.id}`}>{t("newTab")}</a>
          </> : null}
          {snapshot.canOperate && lease && ["ready", "starting", "stopping"].includes(lease.state) ? (
            <Button type="button" size="sm" variant="secondary" disabled={!!operation} onClick={() => void stop()}>{t(operation === "stop" ? "stopping" : "stop")}</Button>
          ) : null}
          {snapshot.canOperate && lease && lease.state !== "ready" ? (
            <Button type="button" size="sm" variant="secondary"
              onClick={() => void readFailureLogs()}>{t("logs")}</Button>
          ) : null}
        </div>
        {failedLogs !== undefined ? <pre className="max-h-56 overflow-auto whitespace-pre-wrap text-xs">{failedLogs || t("emptyLogs")}</pre> : null}
        {show && lease?.state === "ready" ? (
          <LivePreviewBrowser key={lease.id} runId={runId} leaseId={lease.id} onAttachCapture={onAttachCapture} />
        ) : null}
      </> : null}
      {error ? <p role="alert" className="text-sm text-mute">{t("unavailable")}</p> : null}
    </div> : null}
  </details>;
}
