import type { ReactElement, ReactNode } from "react";

import { useTranslations } from "next-intl";

export function AgentActivityGroup({
  ids,
  open,
  onToggle,
  renderActivity,
}: {
  ids: readonly string[];
  open: boolean;
  onToggle: () => void;
  renderActivity: () => ReactNode;
}): ReactElement {
  const t = useTranslations("transcriptView");

  return (
    <div className="min-w-0">
      {open
        ? null
        : ids.map((id) => (
            <span
              key={id}
              aria-hidden="true"
              className="block h-0"
              data-transcript-message-id={id}
            />
          ))}
      <button
        aria-expanded={open}
        className="flex items-center gap-2 rounded px-2 py-1 font-mono text-[11px] text-mute hover:text-ink focus-visible:outline-2"
        type="button"
        onClick={onToggle}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        {t("activity", { count: ids.length })}
      </button>
      {open ? <div className="mt-2 space-y-2">{renderActivity()}</div> : null}
    </div>
  );
}
