"use client";

import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";

const listing = z.object({
  items: z.array(z.object({ id: z.guid(), label: z.string(), profile: z.enum(["static", "interactive"]) })),
  nextCursor: z.string().nullable(),
  interactiveAvailable: z.boolean(),
});
const sessionReceipt = z.object({ id: z.guid(), url: z.url() });
type Item = z.infer<typeof listing>["items"][number];
type Selected = { item: Item; url: string; sessionId?: string };

export function WebPreviewGallery({ runId }: Readonly<{ runId: string }>): ReactElement {
  const t = useTranslations("webPreview");
  const [list, setList] = useState<z.infer<typeof listing>>();
  const [cursor, setCursor] = useState<string>();
  const [current, setCurrent] = useState<Selected>();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const endpoint = `/api/runs/${encodeURIComponent(runId)}/web-previews`;

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void fetch(cursor ? `${endpoint}?${new URLSearchParams({ before: cursor })}` : endpoint, { signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Report catalog unavailable");
        return listing.parse(await response.json());
      })
      .then((catalog) => { if (!abort.signal.aborted) setList(catalog); })
      .catch(() => { if (!abort.signal.aborted) setError(true); });
    return () => abort.abort();
  }, [open, endpoint, cursor]);

  async function revoke(selection?: Selected) {
    if (!selection?.sessionId) return;
    const url = `${endpoint}/${selection.item.id}?${new URLSearchParams({ sessionId: selection.sessionId })}`;
    const response = await fetch(url, { method: "DELETE" });
    if (!response.ok) throw new Error("Preview session could not be closed");
  }

  async function select(item: Item, tab: boolean) {
    setError(false);
    const tabWindow = tab ? window.open("about:blank", "_blank") : null;
    if (tab && !tabWindow) {
      setError(true);
      return;
    }
    if (tabWindow) tabWindow.opener = null;
    setBusy(true);
    try {
      if (!tab) await revoke(current);
      const url = `${endpoint}/${item.id}`;
      const session = item.profile === "interactive" ? await fetch(url, { method: "POST" }) : null;
      if (session && !session.ok) throw new Error("Preview session unavailable");
      const receipt = session ? sessionReceipt.parse(await session.json()) : null;
      const destination = receipt?.url ?? url;
      if (tabWindow) tabWindow.location.replace(destination);
      else setCurrent({ item, url: destination, sessionId: receipt?.id });
    } catch {
      tabWindow?.close();
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  async function close() {
    setBusy(true);
    try {
      await revoke(current);
      setCurrent(undefined);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <details className="grid min-w-0 rounded-md border border-line bg-paper p-2"
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        const isOpen = event.currentTarget.open;
        if (isOpen) setError(false);
        setOpen(isOpen);
      }}>
      <summary className="cursor-pointer text-sm font-semibold">{t("title")}</summary>
      {/* Keep the iframe alive while collapsed. Its exchange URL is single-use. */}
      {open || current ? (
        <div className="mt-2 grid min-w-0 gap-2">
          {error ? <p role="status" className="text-sm text-mute">{t("unavailable")}</p> : null}
          {!list && !error ? <p role="status" className="text-sm text-mute">{t("loading")}</p> : null}
          {list?.items.length === 0 ? <p className="text-sm text-mute">{t("empty")}</p> : null}
          {list?.items.length ? (
            <ul className="grid gap-1">
              {list.items.map((item) => {
                const supported = item.profile === "static" || list.interactiveAvailable;
                return (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-line p-1">
                    <span className="break-all text-sm">{item.label}</span>
                    <div className="flex flex-wrap gap-1">
                      <Button type="button" size="sm" disabled={!supported || busy} onClick={() => void select(item, false)}>{t("open")}</Button>
                      <Button type="button" size="sm" variant="secondary" disabled={!supported || busy}
                        onClick={() => void select(item, true)}>{t("newTab")}</Button>
                      {!supported ? <span className="text-sm text-mute">{t("isolationUnavailable")}</span> : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {list?.nextCursor ? <Button type="button" size="sm" variant="secondary" onClick={() => {
            setError(false);
            setList(undefined);
            setCursor(list.nextCursor ?? undefined);
          }}>{t("more")}</Button> : null}
          {current ? (
            <>
              <Button className="justify-self-start" type="button" size="sm" variant="secondary" disabled={busy}
                onClick={() => void close()}>{t("close")}</Button>
              <iframe key={current.url} title={current.item.label} src={current.url} referrerPolicy="no-referrer"
                sandbox={current.item.profile === "interactive" ? "allow-scripts allow-same-origin allow-downloads" : ""}
                className="h-[min(65dvh,52rem)] min-h-56 w-full rounded border border-line" />
            </>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}
