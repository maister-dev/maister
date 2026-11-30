import type { ReactElement } from "react";
import type { SpaceInitiativeSummary } from "@/lib/spaces/types";
import type { SpaceWorkDetails } from "@/lib/spaces/overview";

import { ArrowTopRightOnSquareIcon } from "@heroicons/react/24/outline";
import { getTranslations } from "next-intl/server";
import Link from "next/link";

export async function EngineeringSpaceView({
  details,
  initiatives,
}: {
  details: SpaceWorkDetails;
  initiatives: SpaceInitiativeSummary[];
}): Promise<ReactElement> {
  const t = await getTranslations("spaces");

  return (
    <div className="grid gap-5 text-ink" data-testid="engineering-space-view">
      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-4">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="m-0 text-2xl font-semibold text-ink">
              {details.name}
            </h1>
            <span
              className={
                details.status === "retired"
                  ? "rounded-full border border-line bg-ivory px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute"
                  : "rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-emerald-700 dark:text-emerald-300"
              }
            >
              {details.status === "retired"
                ? t("statusRetired")
                : t("statusActive")}
            </span>
            {details.ownerFrozen ? (
              <span className="rounded-full border border-amber-line bg-amber-soft px-2.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-amber">
                {t("statusOwnerFrozen")}
              </span>
            ) : null}
          </div>
          {details.description ? (
            <p className="m-0 max-w-2xl text-sm text-mute">
              {details.description}
            </p>
          ) : null}
        </div>
        <Link
          className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-paper px-3 py-1.5 text-xs font-medium text-ink hover:bg-ivory"
          href={`/product/spaces/${details.spaceId}`}
          prefetch={false}
        >
          <ArrowTopRightOnSquareIcon aria-hidden="true" className="size-3.5" />
          {t("productSpace")}
        </Link>
      </header>

      <section aria-label={t("authorizedProjectsTitle")} className="grid gap-3">
        <h2 className="m-0 text-sm font-semibold text-ink">
          {t("authorizedProjectsTitle")}
        </h2>
        {details.projects.length === 0 ? (
          <p className="m-0 rounded-xl border border-line bg-paper p-4 text-xs text-mute">
            {t("emptyProjectsInSpace")}
          </p>
        ) : (
          <ul className="m-0 grid gap-3 p-0 md:grid-cols-2">
            {details.projects.map((project) => (
              <li
                key={project.projectId}
                className="flex flex-col justify-between gap-2 rounded-xl border border-line bg-paper p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link
                    className="truncate text-base font-semibold text-ink hover:underline"
                    href={`/projects/${project.slug}`}
                    prefetch={false}
                  >
                    {project.name}
                  </Link>
                  {project.roleLabel ? (
                    <span className="rounded-full border border-line bg-ivory px-2 py-0.5 font-mono text-[10px] text-ink-2">
                      {project.roleLabel}
                    </span>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-3 font-mono text-[11px] text-mute">
                  <span>
                    {t("stats.inProgress", {
                      count: project.work.inProgress.length,
                    })}
                  </span>
                  <span>
                    {t("stats.pending", {
                      count:
                        project.work.pending.length +
                        project.work.intents.length,
                    })}
                  </span>
                  <span>
                    {t("stats.working", {
                      count: project.work.working.length,
                    })}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section
        className="grid gap-2 border-t border-line pt-4"
        data-testid="engineering-release-work"
      >
        <h2 className="m-0 text-sm font-semibold">{t("release.delivery")}</h2>
        {initiatives.length ? (
          <ul className="divide-y divide-line">
            {initiatives.map((initiative) => (
              <li key={initiative.initiativeId} className="py-2 text-sm">
                <Link
                  className="text-amber"
                  href={`/spaces/${details.spaceId}/initiatives/${initiative.initiativeId}`}
                  prefetch={false}
                >
                  {initiative.title}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-sm text-mute">{t("release.noCandidate")}</p>
        )}
      </section>
    </div>
  );
}
