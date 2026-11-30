import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { DiscussionBindTargetOption } from "@/components/spaces/discussion-bind-modal";
import type { DiscussionScopeProjectOption } from "@/components/spaces/discussion-view";

import { and, asc, eq, inArray } from "drizzle-orm";
import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { DiscussionView } from "@/components/spaces/discussion-view";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import {
  getSpaceDiscussion,
  listSpaceDiscussionMessages,
} from "@/lib/spaces/conversations";
import { spaceUuidSchema } from "@/lib/spaces/schemas";
import { getSpace } from "@/lib/spaces/store";

const { projects, spaceDiscussionViewerStates, spaceMembers, spaces } = schema;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("spaces.discussions");

  return { title: t("sectionTitle") };
}

function parseAnchorParam(
  raw: string | string[] | undefined,
): string | undefined {
  const val = Array.isArray(raw) ? raw[0] : raw;

  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();

  return spaceUuidSchema.safeParse(trimmed).success ? trimmed : undefined;
}

export default async function ProductDiscussionPage({
  params,
  searchParams,
}: {
  params: Promise<{ discussionId: string }>;
  searchParams: Promise<{
    message?: string | string[];
    anchor?: string | string[];
  }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [{ discussionId }, search] = await Promise.all([params, searchParams]);

  if (!spaceUuidSchema.safeParse(discussionId).success) {
    notFound();
  }

  const anchorMessageId =
    parseAnchorParam(search.anchor) ?? parseAnchorParam(search.message);
  const db = getDb();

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
      notFound();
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

  return (
    <DiscussionView
      key={discussionId}
      anchorMessageId={anchorMessageId ?? null}
      bindableProjects={bindTargets[1]}
      bindableSpaces={bindTargets[0]}
      initialDetail={detail}
      initialHasMoreBefore={messagePage.hasMoreBefore}
      initialMessages={messagePage.items}
      initialViewerRevision={viewerRow?.revision ?? 1}
      scopeProject={scopeProjectRow}
      scopeSpace={
        scopeSpaceDetail
          ? {
              id: scopeSpaceDetail.id,
              slug: scopeSpaceDetail.slug,
              name: scopeSpaceDetail.name,
            }
          : null
      }
      spaceProjects={spaceProjects}
      viewerId={user.id}
    />
  );
}
