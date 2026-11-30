import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { SpaceOverviewGroupBy } from "@/lib/spaces/types";

import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { SpaceAttentionList } from "@/components/spaces/space-attention-list";
import { listSpacePendingDecisions } from "@/lib/spaces/attention";
import { SpaceOverview } from "@/components/spaces/space-overview";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  getSpaceWorkDetails,
  listEnrollableProjects,
  listSpaceOwnerRecoveryCandidates,
} from "@/lib/spaces/overview";
import { listSpaceInitiatives } from "@/lib/spaces/initiatives";
import { listSpaceDiscussions } from "@/lib/spaces/conversations";
import { spaceUuidSchema } from "@/lib/spaces/schemas";
import { getSpace } from "@/lib/spaces/store";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("spaces");

  return { title: t("productSpace") };
}

function parseGroupBy(
  raw: string | string[] | undefined,
): SpaceOverviewGroupBy {
  const val = Array.isArray(raw) ? raw[0] : raw;

  return val === "project" ? "project" : "initiative";
}

export default async function ProductSpacePage({
  params,
  searchParams,
}: {
  params: Promise<{ spaceId: string }>;
  searchParams: Promise<{ groupBy?: string | string[] }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [{ spaceId }, search] = await Promise.all([params, searchParams]);

  if (!spaceUuidSchema.safeParse(spaceId).success) {
    notFound();
  }

  const db = getDb();
  let workDetails;
  let detail;
  let discussionsPage;
  let initiativesPage;

  try {
    [workDetails, detail, discussionsPage, initiativesPage] = await Promise.all(
      [
        getSpaceWorkDetails(db, user, spaceId),
        getSpace(db, user, spaceId),
        listSpaceDiscussions(db, user, {
          scopeKind: "space",
          scopeId: spaceId,
          archived: false,
          limit: 50,
        }),
        listSpaceInitiatives(db, user, spaceId),
      ],
    );
  } catch (err) {
    if (isMaisterError(err) && err.code === "PRECONDITION") {
      notFound();
    }
    throw err;
  }

  const isGlobalAdmin = user.role === "admin";
  const needsProjects = detail.canEdit;
  const needsCandidates = isGlobalAdmin && detail.ownerFrozen;

  const [enrollableProjects, candidateUsers] = await Promise.all([
    needsProjects ? listEnrollableProjects(db, user) : Promise.resolve([]),
    needsCandidates
      ? listSpaceOwnerRecoveryCandidates(db, user)
      : Promise.resolve([]),
  ]);

  const t = await getTranslations("spaces");
  const decisions = await listSpacePendingDecisions(db, user, spaceId);

  return (
    <>
      <SpaceAttentionList
        heading={t("initiative.decisions")}
        items={decisions}
      />
      <SpaceOverview
        candidateUsers={candidateUsers}
        discussions={discussionsPage.items}
        enrollableProjects={enrollableProjects}
        groupBy={parseGroupBy(search.groupBy)}
        initialSpace={detail}
        initiatives={initiativesPage.items}
        isGlobalAdmin={isGlobalAdmin}
        workDetails={workDetails}
      />
    </>
  );
}
