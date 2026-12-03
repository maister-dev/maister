"use client";

import type { ReactElement } from "react";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

export function RecordingView({ src, label }: Readonly<{ src: string; label: string }>): ReactElement {
  const t = useTranslations("mediaData");
  const player = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  return (
    <div className="grid min-w-0 gap-2">
      {/* This recording profile has no caption track. Native controls retain keyboard access. */}
      {/* eslint-disable-next-line jsx-a11y-x/media-has-caption */}
      <video
        ref={player}
        src={src}
        controls
        playsInline
        preload="metadata"
        aria-label={label}
        className="max-h-[60vh] w-full rounded border border-line bg-black"
        onError={() => setFailed(true)}
      />
      {failed ? <p role="status" className="text-sm text-mute">{t("recordingUnavailable")}</p> : (
        <label className="flex items-center gap-2 text-sm">
          {t("playbackSpeed")}
          <select
            className="rounded border border-line bg-paper px-2 py-1"
            defaultValue="1"
            onChange={(event) => {
              if (player.current) player.current.playbackRate = Number(event.currentTarget.value);
            }}
          >
            {[0.5, 1, 1.5, 2].map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
          </select>
        </label>
      )}
    </div>
  );
}
