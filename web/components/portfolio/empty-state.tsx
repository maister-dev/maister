import type { ReactElement } from "react";

import { ArrowRightIcon, PlusIcon } from "@heroicons/react/24/outline";
import { getTranslations } from "next-intl/server";
import Link from "next/link";

import { LogoMark } from "@/components/logo";

export async function EmptyState({
  canCreate,
}: {
  canCreate: boolean;
}): Promise<ReactElement> {
  const t = await getTranslations("portfolio");

  const tips = [t("esTip1"), t("esTip2"), t("esTip3")];

  return (
    <section
      className="flex flex-col items-center justify-center rounded-2xl border-[1.5px] border-dashed border-line bg-[repeating-linear-gradient(45deg,transparent_0_14px,color-mix(in_oklab,var(--line)_28%,transparent)_14px_15px)] px-6 pb-12 pt-20 text-center"
      data-testid="portfolio-empty-state"
    >
      <div className="mb-6 inline-flex h-[72px] w-[72px] items-center justify-center rounded-[20px] border border-amber-line bg-paper text-amber shadow-[0_20px_40px_-20px_var(--amber)]">
        <LogoMark className="h-8 w-8" />
      </div>
      <h2 className="mb-2 text-[26px] font-semibold tracking-[-0.022em] text-ink">
        {t("emptyTitle")}{" "}
        <em className="not-italic text-amber">{t("emptyTitleEm")}</em>
      </h2>
      <p className="mb-7 max-w-[44ch] text-sm leading-[1.55] text-mute">
        {t("emptyBody")}
      </p>
      <div className="flex flex-wrap items-center justify-center gap-2.5">
        {canCreate ? (
          <Link
            className="inline-flex items-center gap-2 rounded-full bg-amber px-[22px] py-3 text-[13.5px] font-semibold text-white shadow-[0_8px_24px_-8px_var(--amber)] transition-transform hover:-translate-y-px hover:bg-amber-2"
            href="/projects/new"
          >
            <PlusIcon aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span>{t("connectRepo")}</span>
            <ArrowRightIcon
              aria-hidden="true"
              className="h-4 w-4 shrink-0 opacity-[0.85]"
            />
          </Link>
        ) : (
          <p className="m-0 rounded-full border border-line bg-paper px-[18px] py-3 text-[13.5px] text-mute">
            {t("askAdmin")}
          </p>
        )}
      </div>
      <div className="mt-8 grid w-full max-w-[640px] grid-cols-1 gap-3 sm:grid-cols-3">
        {tips.map((tip) => (
          <div
            key={tip}
            className="rounded-[10px] border border-line bg-paper px-3.5 py-3 text-left text-xs leading-[1.45] text-ink-2"
          >
            {tip}
          </div>
        ))}
      </div>
    </section>
  );
}
