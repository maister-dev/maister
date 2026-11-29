import type { ReactElement } from "react";
import type { getSpaceReleaseSet } from "@/lib/spaces/release-set";

import { getTranslations } from "next-intl/server";
import Link from "next/link";

type Release = Awaited<ReturnType<typeof getSpaceReleaseSet>>;

export async function EngineeringReleaseMatrix({
  release,
}: {
  release: Release;
}): Promise<ReactElement> {
  const t = await getTranslations("spaces.release");
  return (
    <section className="grid gap-4" aria-labelledby="release-matrix">
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="m-0 text-xl font-semibold" id="release-matrix">
          {t("matrix")}
        </h2>
        <span className="text-sm font-semibold text-mute">
          {t(`status.${release.status}`)}
        </span>
      </header>
      <p className="m-0 text-sm text-mute">
        {t(
          release.transitionSafetySummary.targetPassed
            ? "targetPassed"
            : "targetUnverified",
        )}
      </p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {release.matrixCells.map((cell) => (
          <li
            key={cell.cellKey}
            className="grid gap-1 rounded-xl border border-line bg-paper p-3"
          >
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <strong className="text-sm">
                {t.has(`cell.${cell.cellKey}`)
                  ? t(`cell.${cell.cellKey}`)
                  : t("transition")}
              </strong>
              <span className="text-xs text-mute">
                {t(`outcome.${cell.outcome}`)}
              </span>
            </div>
            {cell.summary ? (
              <p className="m-0 text-sm text-ink">{cell.summary}</p>
            ) : null}
            <details className="text-xs text-mute">
              <summary className="cursor-pointer">{t("exactEvidence")}</summary>
              <code className="break-all">{cell.combinationDigest}</code>
              {cell.checks.length > 0 ? (
                <ul className="mt-2 space-y-2">
                  {cell.checks.map((check) => (
                    <li key={check.id} className="grid gap-1">
                      <span>
                        {check.checkName} · {check.engineVersion}
                      </span>
                      <code className="break-all">
                        {check.platformSha} · {check.packagePeeledSha}
                      </code>
                      <time dateTime={check.executedAt}>
                        {check.executedAt}
                      </time>
                    </li>
                  ))}
                </ul>
              ) : null}
            </details>
          </li>
        ))}
      </ul>
      <Link
        className="justify-self-start text-sm text-amber"
        href={`/product/spaces/${release.spaceId}/initiatives/${release.initiativeId}`}
        prefetch={false}
      >
        {t("productInitiative")}
      </Link>
    </section>
  );
}
