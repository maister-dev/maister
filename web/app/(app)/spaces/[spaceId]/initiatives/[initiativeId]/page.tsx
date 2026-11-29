import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { notFound } from "next/navigation";

import { EngineeringReleaseMatrix } from "@/components/spaces/engineering-release-matrix";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { hasProjectActionInTx } from "@/lib/spaces/access";
import { readAuthorizedInitiativeAgreement } from "@/lib/spaces/evidence";
import {
  getSpaceReleaseSet,
  listSpaceReleaseSets,
} from "@/lib/spaces/release-set";
import { spaceUuidSchema } from "@/lib/spaces/schemas";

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
  try {
    const { initiative, memberRole, space, agreement } =
      await readAuthorizedInitiativeAgreement(
        db,
        viewer,
        spaceId,
        initiativeId,
      );
    const releases = (
      await listSpaceReleaseSets(db, viewer, spaceId, initiativeId)
    ).items;
    const selected = release
      ? await getSpaceReleaseSet(db, viewer, release)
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
    return (
      <div className="mx-auto grid max-w-5xl gap-5 px-4 py-5">
        <Link
          className="justify-self-start text-sm text-amber"
          href={`/spaces/${spaceId}`}
        >
          {t("initiative.backToSpace")}
        </Link>
        <h1 className="m-0 text-2xl font-semibold">{initiative.title}</h1>
        {selected ? (
          <EngineeringReleaseMatrix
            canManage={canOperate && memberRole === "owner"}
            canOperate={canOperate}
            release={selected}
          />
        ) : (
          <p className="m-0 text-sm text-mute">{t("release.noCandidate")}</p>
        )}
      </div>
    );
  } catch (error) {
    if (isMaisterError(error) && error.code === "PRECONDITION") notFound();
    throw error;
  }
}
