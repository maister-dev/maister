"use client";

import type { ReactElement } from "react";
import type {
  ImageRegion,
  ImageRevisionAnchor,
} from "@/lib/media-review/image-anchor";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import { TextareaField } from "@/components/ui/text-field";
import {
  imageRegion,
  imageRevisionAnchor,
  normalizedImagePoint,
} from "@/lib/media-review/image-anchor";

export type ImageFeedbackDestination =
  { kind: "review"; writable: boolean } | { kind: "scratch"; runId: string };
const imageMeta = z.object({
  generation: z.int().positive(),
  representations: z.array(z.object({ kind: z.string(), sha256: z.string() })),
});
type SelectedImage = {
  url: string;
  generation: number;
  sha256: string;
  renditionSha256: string;
};
const feedbackList = z.object({
  items: z.array(
    z.object({ id: z.string(), anchor: imageRevisionAnchor, body: z.string() }),
  ),
});
type SavedFeedback = z.infer<typeof feedbackList>["items"][number];

function RegionMark({
  region,
}: Readonly<{ region: ImageRegion }>): ReactElement {
  return (
    <span
      aria-hidden="true"
      className={
        region.kind === "point"
          ? "pointer-events-none absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-paper"
          : "pointer-events-none absolute border-2 border-accent"
      }
      style={{
        left: `${100 * region.x}%`,
        top: `${100 * region.y}%`,
        ...(region.kind === "rectangle" && {
          width: `${100 * region.width}%`,
          height: `${100 * region.height}%`,
        }),
      }}
    />
  );
}

export function ImageFeedbackPanel({
  sourceRunId,
  attachmentId,
  name,
  destination,
}: Readonly<{
  sourceRunId: string;
  attachmentId: string;
  name: string;
  destination: ImageFeedbackDestination;
}>): ReactElement {
  const t = useTranslations("mediaFeedback");
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<SelectedImage>();
  const [draftRegion, setDraftRegion] = useState<ImageRegion>({
    kind: "point",
    x: 0.5,
    y: 0.5,
  });
  const [status, setStatus] = useState<
    "unavailable" | "refused" | "sent" | null
  >(null);
  const [body, setBody] = useState("");
  const [pending, setPending] = useState(false);
  const [intent, setIntent] = useState<string>();
  const [saved, setSaved] = useState<SavedFeedback[]>([]);
  const [active, setActive] = useState<string>();
  const [reload, setReload] = useState(0);
  const [listUnavailable, setListUnavailable] = useState(false);
  const path = `/api/runs/${encodeURIComponent(sourceRunId)}/attachments/${encodeURIComponent(attachmentId)}`;
  const feedbackUrl =
    destination.kind === "scratch"
      ? `${path}/feedback?${new URLSearchParams({ targetRunId: destination.runId })}`
      : `${path}/feedback`;
  const writable = destination.kind === "scratch" || destination.writable;
  const savedRegion = saved.find((item) => item.id === active)?.anchor.region;
  const region = savedRegion ?? draftRegion;
  const validRegion = imageRegion.safeParse(region);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    const init = { signal: abort.signal, cache: "no-store" } as const;
    let url: string | undefined;
    void Promise.all([
      fetch(path, init),
      fetch(`${path}/representations/preview`, init),
    ])
      .then(async ([metadataResponse, image]) => {
        if (
          !metadataResponse.ok ||
          !image.ok ||
          !["image/png", "image/jpeg"].includes(
            image.headers.get("content-type") ?? "",
          )
        )
          throw new Error("Image annotation is unavailable");
        const metadata = imageMeta.parse(await metadataResponse.json());
        const sha256 = metadata.representations.find(
          ({ kind }) => kind === "original",
        )?.sha256;
        if (!sha256) throw new Error("Image seal is unavailable");
        const bytes = await image.arrayBuffer();
        const rendition = await crypto.subtle.digest("SHA-256", bytes);
        if (abort.signal.aborted) return;
        url = URL.createObjectURL(
          new Blob([bytes], { type: image.headers.get("content-type") ?? "" }),
        );
        setSelected({
          url,
          generation: metadata.generation,
          sha256,
          renditionSha256: Array.from(new Uint8Array(rendition), (byte) =>
            byte.toString(16).padStart(2, "0"),
          ).join(""),
        });
      })
      .catch(() => {
        if (!abort.signal.aborted) setStatus("unavailable");
      });

    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [open, path]);

  useEffect(() => {
    if (!open || !selected) return;
    const abort = new AbortController();
    void fetch(feedbackUrl, { signal: abort.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Feedback is unavailable");
        return feedbackList.parse(await response.json());
      })
      .then(({ items }) => {
        if (abort.signal.aborted) return;
        setListUnavailable(false);
        setSaved(
          items.filter(
            ({ anchor }) =>
              anchor.attachmentId === attachmentId &&
              anchor.generation === selected.generation &&
              anchor.sha256 === selected.sha256 &&
              anchor.renditionSha256 === selected.renditionSha256,
          ),
        );
      })
      .catch(() => {
        if (abort.signal.aborted) return;
        setSaved([]);
        setListUnavailable(true);
      });
    return () => abort.abort();
  }, [attachmentId, feedbackUrl, open, reload, selected]);

  function changeRegion(next: ImageRegion): void {
    setActive(undefined);
    setDraftRegion(next);
    setIntent(undefined);
    setStatus(null);
  }

  async function send(): Promise<void> {
    if (!selected || pending || !validRegion.success || !body.trim()) return;
    const intentKey = intent ?? crypto.randomUUID();
    setIntent(intentKey);
    setPending(true);
    setStatus(null);
    const anchor: ImageRevisionAnchor = {
      kind: "image",
      attachmentId,
      generation: selected.generation,
      sha256: selected.sha256,
      renditionSha256: selected.renditionSha256,
      region: validRegion.data,
    };
    const payload = { anchor, body: body.trim(), intentKey };
    const endpoint =
      destination.kind === "review"
        ? `/api/runs/${encodeURIComponent(sourceRunId)}/review-comments`
        : `${path}/feedback`;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          destination.kind === "review"
            ? payload
            : { ...payload, targetRunId: destination.runId },
        ),
      });
      if (!response.ok) {
        setStatus("refused");
        return;
      }
      setStatus("sent");
      setBody("");
      setIntent(undefined);
      setReload((previous) => previous + 1);
    } catch {
      setStatus("refused");
    } finally {
      setPending(false);
    }
  }

  return (
    <details
      className="mt-2"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        setSelected(undefined);
        setStatus(null);
        setSaved([]);
        setActive(undefined);
        setListUnavailable(false);
      }}
    >
      <summary className="cursor-pointer text-sm font-medium">
        {t(writable ? "title" : "previous")}
      </summary>
      {open && selected ? (
        <form
          className="mt-2 grid gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <button
            type="button"
            disabled={!writable}
            className="relative w-fit max-w-full rounded border border-line"
            aria-label={t("pick")}
            onClick={(event) => {
              const rect = event.currentTarget
                .querySelector("img")
                ?.getBoundingClientRect();
              const point =
                event.detail && rect
                  ? normalizedImagePoint(rect, event.clientX, event.clientY)
                  : { kind: "point" as const, x: 0.5, y: 0.5 };
              if (!point) return;
              if (region.kind === "point") changeRegion(point);
              else
                changeRegion({
                  ...region,
                  x: Math.min(point.x, 1 - region.width),
                  y: Math.min(point.y, 1 - region.height),
                });
            }}
          >
            {/* This blob contains the authorized oriented raster returned by the viewer. */}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={selected.url}
              alt={name}
              className="block h-auto max-w-full"
            />
            {(savedRegion || writable) && validRegion.success ? (
              <RegionMark region={validRegion.data} />
            ) : null}
          </button>
          {saved.length ? (
            <ul aria-label={t("previous")} className="grid gap-1">
              {saved.map((item) => (
                <li key={item.id}>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-auto whitespace-normal text-left"
                    aria-pressed={item.id === active}
                    onClick={() => {
                      setActive(item.id === active ? undefined : item.id);
                      setIntent(undefined);
                      setStatus(null);
                    }}
                  >
                    {item.body}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {listUnavailable ? (
            <p role="status">{t("previousUnavailable")}</p>
          ) : null}
          {writable ? (
            <>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  aria-pressed={region.kind === "point"}
                  onClick={() =>
                    changeRegion({ kind: "point", x: region.x, y: region.y })
                  }
                >
                  {t("point")}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-pressed={region.kind === "rectangle"}
                  onClick={() =>
                    changeRegion({
                      kind: "rectangle",
                      x: Math.min(0.8, region.x),
                      y: Math.min(0.8, region.y),
                      width: 0.2,
                      height: 0.2,
                    })
                  }
                >
                  {t("rectangle")}
                </Button>
              </div>
              <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                {Object.entries(region).flatMap(([field, value]) =>
                  typeof value === "number"
                    ? [
                        <label key={field} className="grid gap-1 text-xs">
                          {t(`coordinate.${field}`)}
                          <input
                            type="number"
                            min={0}
                            max={100}
                            step="any"
                            value={
                              Number.isFinite(value)
                                ? Math.round(value * 10_000) / 100
                                : ""
                            }
                            className="min-w-0 rounded border border-line bg-paper p-1"
                            onChange={(event) =>
                              changeRegion({
                                ...region,
                                [field]:
                                  event.currentTarget.valueAsNumber / 100,
                              })
                            }
                          />
                        </label>,
                      ]
                    : [],
                )}
              </div>
              <TextareaField
                label={t("comment")}
                value={body}
                maxLength={4_000}
                onChange={(value) => {
                  setBody(value);
                  setIntent(undefined);
                  setStatus(null);
                }}
              />
              <Button
                size="sm"
                type="submit"
                disabled={!validRegion.success || !body.trim()}
                isPending={pending}
              >
                {t("submit")}
              </Button>
            </>
          ) : null}
        </form>
      ) : null}
      {open ? (
        <p role="status" className="mt-1 text-sm text-mute">
          {status ? t(status) : selected ? null : t("loading")}
        </p>
      ) : null}
    </details>
  );
}
