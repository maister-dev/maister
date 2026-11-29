import type { ReactElement } from "react";
import type { SpaceOverviewGroupBy } from "@/lib/spaces/types";

import { notFound } from "next/navigation";

import { SpaceOverview } from "@/components/spaces/space-overview";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  getSpaceWorkDetails,
  listEnrollableProjects,
  listSpaceCandidateUsers,
} from "@/lib/spaces/overview";
import { spaceUuidSchema } from "@/lib/spaces/schemas";
import { getSpace } from "@/lib/spaces/store";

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

  try {
    [workDetails, detail] = await Promise.all([
      getSpaceWorkDetails(db, user, spaceId),
      getSpace(db, user, spaceId),
    ]);
  } catch (err) {
    if (isMaisterError(err) && err.code === "PRECONDITION") {
      notFound();
    }
    throw err;
  }

  const isGlobalAdmin = user.role === "admin";
  const needsProjects = detail.canEdit;
  const needsCandidates =
    detail.canManageMembers || (isGlobalAdmin && detail.ownerFrozen);

  const [enrollableProjects, candidateUsers] = await Promise.all([
    needsProjects ? listEnrollableProjects(db, user) : Promise.resolve([]),
    needsCandidates ? listSpaceCandidateUsers(db) : Promise.resolve([]),
  ]);

  return (
    <SpaceOverview
      candidateUsers={candidateUsers}
      enrollableProjects={enrollableProjects}
      groupBy={parseGroupBy(search.groupBy)}
      initialSpace={detail}
      isGlobalAdmin={isGlobalAdmin}
      workDetails={workDetails}
    />
  );
}
