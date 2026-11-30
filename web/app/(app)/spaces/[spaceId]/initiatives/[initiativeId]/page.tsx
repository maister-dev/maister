import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { notFound } from "next/navigation";
import { inArray } from "drizzle-orm";

import { EngineeringReleaseSetup } from "@/components/spaces/engineering-release-setup";
import { projects } from "@/lib/db/schema";
import { EngineeringReleaseMatrix } from "@/components/spaces/engineering-release-matrix";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { hasProjectActionInTx } from "@/lib/spaces/access";
import { readAuthorizedInitiativeAgreement } from "@/lib/spaces/evidence";
import {
  getSpaceReleaseSet,
  listSpaceReleaseSets,
  listSpaceReleaseTargets,
} from "@/lib/spaces/release-set";
import { spaceUuidSchema } from "@/lib/spaces/schemas";
import { listViewerRestoreTargets } from "@/lib/spaces/release-step-store";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("spaces.initiative");

  return { title: t("sectionTitle") };
}

function notFoundWhenInvisible(error: unknown): never {
  if (isMaisterError(error) && error.code === "PRECONDITION") notFound();
  throw error;
}

export default async function EngineeringInitiativePage({
  params,
  searchParams,
}: {
  params: Promise<{ spaceId: string; initiativeId: string }>;
  searchParams: Promise<{ release?: string }>;
}): Promise<ReactElement> {
  const viewer = await requireActiveSession();
  const { spaceId, initiativeId } = await params;
  const { release } = await searchParams;

  if (
    [spaceId, initiativeId, ...(release ? [release] : [])].some(
      (id) => !spaceUuidSchema.safeParse(id).success,
    )
  )
    notFound();
  const t = await getTranslations("spaces");
  const db = getDb();
  const { initiative, memberRole, space, agreement } =
    await readAuthorizedInitiativeAgreement(
      db,
      viewer,
      spaceId,
      initiativeId,
    ).catch(notFoundWhenInvisible);
  const releases = (
    await listSpaceReleaseSets(db, viewer, spaceId, initiativeId)
  ).items;
  const selected = release
    ? await getSpaceReleaseSet(db, viewer, release).catch(notFoundWhenInvisible)
    : releases.at(0);

  if (
    selected &&
    (selected.spaceId !== spaceId || selected.initiativeId !== initiativeId)
  )
    notFound();
  const projectAuthority = await Promise.all(
    agreement.participatingProjectIds.map((projectId) =>
      hasProjectActionInTx(db, projectId, viewer, ["managePackages"]),
    ),
  );
  const canOperate =
    space.status === "active" &&
    !space.ownerFrozenAt &&
    memberRole !== "reader" &&
    projectAuthority.every(Boolean);
  const canConfigure =
    canOperate &&
    agreement.coverageKind === "release_coupled" &&
    (memberRole === "owner" || initiative.ownerUserId === viewer.id);
  const [targets, participating] = canConfigure
    ? await Promise.all([
        listSpaceReleaseTargets(db, viewer, spaceId),
        db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(inArray(projects.id, agreement.participatingProjectIds)),
      ])
    : [{ items: [] }, []];
  const restoreTargets =
    canOperate && selected && selected.status !== "stale"
      ? await listViewerRestoreTargets(db, selected.releaseSetId, viewer.id)
      : new Map<string, string>();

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
