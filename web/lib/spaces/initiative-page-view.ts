import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";

import { inArray } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { hasProjectActionInTx } from "@/lib/spaces/access";
import { readAuthorizedInitiativeAgreement } from "@/lib/spaces/evidence";
import {
  getSpaceReleaseSet,
  listSpaceReleaseSets,
  listSpaceReleaseTargets,
} from "@/lib/spaces/release-set";
import { listViewerRestoreTargets } from "@/lib/spaces/release-step-store";
import { spaceUuidSchema } from "@/lib/spaces/schemas";

export async function loadEngineeringInitiativePageData(
  viewer: Pick<SessionUser, "id" | "role">,
  spaceId: string,
  initiativeId: string,
  releaseId: string | undefined,
  db: Db = getDb(),
) {
  if (
    [spaceId, initiativeId, ...(releaseId ? [releaseId] : [])].some(
      (id) => !spaceUuidSchema.safeParse(id).success,
    )
  ) {
    return null;
  }

  let authorized;

  try {
    authorized = await readAuthorizedInitiativeAgreement(
      db,
      viewer,
      spaceId,
      initiativeId,
    );
  } catch (error) {
    if (isMaisterError(error) && error.code === "PRECONDITION") return null;
    throw error;
  }

  const { initiative, memberRole, space, agreement } = authorized;
  const releases = (
    await listSpaceReleaseSets(db, viewer, spaceId, initiativeId)
  ).items;

  let selected;

  if (releaseId) {
    try {
      selected = await getSpaceReleaseSet(db, viewer, releaseId);
    } catch (error) {
      if (isMaisterError(error) && error.code === "PRECONDITION") return null;
      throw error;
    }
  } else {
    selected = releases.at(0);
  }

  if (
    selected &&
    (selected.spaceId !== spaceId || selected.initiativeId !== initiativeId)
  ) {
    return null;
  }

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

  const [targets, participating, restoreTargets] = await Promise.all([
    canConfigure
      ? listSpaceReleaseTargets(db, viewer, spaceId)
      : Promise.resolve({ items: [] }),
    canConfigure && agreement.participatingProjectIds.length > 0
      ? db
          .select({ id: projects.id, name: projects.name })
          .from(projects)
          .where(inArray(projects.id, agreement.participatingProjectIds))
      : Promise.resolve([]),
    canOperate && selected && selected.status !== "stale"
      ? listViewerRestoreTargets(db, selected.releaseSetId, viewer.id)
      : Promise.resolve(new Map<string, string>()),
  ]);

  return {
    initiative,
    memberRole,
    space,
    agreement,
    releases,
    selected,
    canOperate,
    canConfigure,
    targets,
    participating,
    restoreTargets,
  };
}
