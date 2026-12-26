import "server-only";

import type { DiscussionBindTargetOption } from "@/components/spaces/discussion-bind-modal";
import type { DiscussionScopeProjectOption } from "@/components/spaces/discussion-view";
import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, inArray } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import {
  projects,
  spaceDiscussionViewerStates,
  spaceMembers,
  spaces,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import {
  getSpaceDiscussion,
  listSpaceDiscussionMessages,
} from "@/lib/spaces/conversations";
import { spaceUuidSchema } from "@/lib/spaces/schemas";
import { getSpace } from "@/lib/spaces/store";

export async function loadProductDiscussionPageData(
  user: SessionUser,
  discussionId: string,
  anchorMessageId: string | undefined,
  db: Db = getDb(),
) {
  if (!spaceUuidSchema.safeParse(discussionId).success) {
    return null;
  }

  let detail;
  let messagePage;

  try {
    [detail, messagePage] = await Promise.all([
      getSpaceDiscussion(db, user, discussionId),
      listSpaceDiscussionMessages(db, user, discussionId, {
        anchorMessageId,
        limit: 50,
      }),
    ]);
  } catch (err) {
    if (
      isMaisterError(err) &&
      (err.code === "PRECONDITION" || err.code === "UNAUTHORIZED")
    ) {
      return null;
    }
    throw err;
  }

  const [viewerRow, scopeSpaceDetail, scopeProjectRow, bindTargets] =
    await Promise.all([
      db
        .select({ revision: spaceDiscussionViewerStates.revision })
        .from(spaceDiscussionViewerStates)
        .where(
          and(
            eq(spaceDiscussionViewerStates.discussionId, discussionId),
            eq(spaceDiscussionViewerStates.userId, user.id),
          ),
        )
        .limit(1)
        .then((rows) => rows[0] ?? null),
      detail.discussion.scopeKind === "space" && detail.discussion.spaceId
        ? getSpace(db, user, detail.discussion.spaceId).catch(() => null)
        : Promise.resolve(null),
      detail.discussion.scopeKind === "project" && detail.discussion.projectId
        ? db
            .select({
              id: projects.id,
              slug: projects.slug,
              name: projects.name,
            })
            .from(projects)
            .where(eq(projects.id, detail.discussion.projectId))
            .limit(1)
            .then((rows) => rows[0] ?? null)
        : Promise.resolve(null),
      detail.canBind
        ? Promise.all([
            db
              .select({
                id: spaces.id,
                slug: spaces.slug,
                name: spaces.name,
              })
              .from(spaces)
              .innerJoin(
                spaceMembers,
                and(
                  eq(spaceMembers.spaceId, spaces.id),
                  eq(spaceMembers.userId, user.id),
                ),
              )
              .where(
                and(
                  eq(spaces.status, "active"),
                  inArray(spaceMembers.role, ["owner", "contributor"]),
                ),
              )
              .orderBy(asc(spaces.name), asc(spaces.id)),
            getVisibleProjects(user.id, user.role, db).then((rows) =>
              rows.map((p) => ({ id: p.id, slug: p.slug, name: p.name })),
            ),
          ])
        : Promise.resolve<
            [DiscussionBindTargetOption[], DiscussionBindTargetOption[]]
          >([[], []]),
    ]);

  const spaceProjects: DiscussionScopeProjectOption[] = scopeSpaceDetail
    ? scopeSpaceDetail.projects
        .filter((project) => project.status === "active")
        .map((project) => ({
          projectId: project.projectId,
          slug: project.slug,
          name: project.name,
        }))
    : [];

  return {
    detail,
    messagePage,
    initialViewerRevision: viewerRow?.revision ?? 1,
    scopeProject: scopeProjectRow,
    scopeSpace: scopeSpaceDetail
      ? {
          id: scopeSpaceDetail.id,
          slug: scopeSpaceDetail.slug,
          name: scopeSpaceDetail.name,
        }
      : null,
    spaceProjects,
    bindableSpaces: bindTargets[0],
    bindableProjects: bindTargets[1],
  };
}
