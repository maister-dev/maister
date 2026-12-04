"use client";

import type { ReactElement } from "react";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { RecordingView } from "./recording-view";

const listing = z.object({ items: z.array(z.object({ id: z.guid(), name: z.string() })) });
type Item = z.infer<typeof listing>["items"][number];

export function RecordingGallery({ runId }: Readonly<{ runId: string }>): ReactElement | null {
  const t = useTranslations("structuredAsk");
  const [items, setItems] = useState<Item[]>([]);
  const [selected, setSelected] = useState<Item>();
  const endpoint = `/api/runs/${encodeURIComponent(runId)}/recordings`;
  useEffect(() => {
    const abort = new AbortController();
    void fetch(endpoint, { signal: abort.signal })
      .then(async (response) => response.ok ? listing.parse(await response.json()).items : [])
      .then((next) => { if (!abort.signal.aborted) setItems(next); })
      .catch(() => { if (!abort.signal.aborted) setItems([]); });
    return () => abort.abort();
  }, [endpoint]);
  if (!items.length) return null;
  return <div className="grid min-w-0 gap-2 border-b border-line py-2">
    <ul className="grid gap-1">
      {items.map((item) => <li key={item.id}>
        <Button type="button" size="sm" variant="ghost" aria-pressed={item.id === selected?.id}
          onClick={() => setSelected(item)}>{item.name}</Button>
      </li>)}
    </ul>
    {selected ? <>
      <RecordingView key={selected.id} label={selected.name} src={`${endpoint}/${selected.id}`} />
      <a className="text-sm text-accent underline" href={`${endpoint}/${selected.id}?view=original`}>{t("downloadMedia")}</a>
    </> : null}
  </div>;
}
