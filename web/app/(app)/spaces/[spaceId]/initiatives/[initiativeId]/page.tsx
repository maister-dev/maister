import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { notFound } from "next/navigation";

import { EngineeringReleaseMatrix } from "@/components/spaces/engineering-release-matrix";
import { EngineeringReleaseSetup } from "@/components/spaces/engineering-release-setup";
import { requireActiveSession } from "@/lib/authz";
import { loadEngineeringInitiativePageData } from "@/lib/spaces/initiative-page-view";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("spaces.initiative");

  return { title: t("sectionTitle") };
}

export default async function EngineeringInitiativePage({
  params,
  searchParams,
}: {
  params: Promise<{ spaceId: string; initiativeId: string }>;
  searchParams: Promise<{ release?: string }>;
}): Promise<ReactElement> {
  const [viewer, { spaceId, initiativeId }, { release }, t] = await Promise.all(
    [
      requireActiveSession(),
      params,
      searchParams,
      getTranslations("spaces"),
    ],
  );
  const data = await loadEngineeringInitiativePageData(
    viewer,
    spaceId,
    initiativeId,
    release,
  );

  if (!data) notFound();

  const {
    initiative,
    memberRole,
    agreement,
    releases,
    selected,
    canOperate,
    canConfigure,
    targets,
    participating,
    restoreTargets,
  } = data;

  return (
    <div className="mx-auto grid max-w-5xl gap-5 px-4 py-5">
      <Link
        className="justify-self-start text-sm text-amber"
        href={`/spaces/${spaceId}`}
      >
        {t("initiative.backToSpace")}
      </Link>
      <h1 className="m-0 text-2xl font-semibold">{initiative.title}</h1>
      {releases.length > 1 ? (
        <nav
          aria-label={t("release.delivery")}
          className="flex flex-wrap gap-2"
        >
          {releases.map((entry) => (
            <Link
              key={entry.releaseSetId}
              aria-current={
                entry.releaseSetId === selected?.releaseSetId
                  ? "page"
                  : undefined
              }
              className="rounded-md border border-line px-2 py-1 text-sm text-ink"
              href={`?release=${entry.releaseSetId}`}
            >
              {entry.candidateTuple.pins
                .map((pin) => (pin.peeledSha ?? pin.commitSha).slice(0, 8))
                .join(" · ")}
              {" · "}
              {t(`release.status.${entry.status}`)}
            </Link>
          ))}
        </nav>
      ) : null}
      {selected ? (
        <EngineeringReleaseMatrix
          canManage={canOperate && memberRole === "owner"}
          canOperate={canOperate}
          release={selected}
          restoreTargets={restoreTargets}
        />
      ) : (
        <p className="m-0 text-sm text-mute">{t("release.noCandidate")}</p>
      )}
      {canConfigure ? (
        <EngineeringReleaseSetup
          key={selected?.releaseSetId ?? "initial"}
          agreementRevision={agreement.agreementRevision}
          canCreateTargets={memberRole === "owner"}
          initiativeId={initiativeId}
          previous={selected}
          projects={participating}
          spaceId={spaceId}
          targets={targets.items.filter((target) =>
            agreement.participatingProjectIds.includes(target.projectId),
          )}
        />
      ) : null}
    </div>
  );
}
