import type { ActivityFeedLabels } from "@/components/activity/activity-feed";
import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getLocale, getTranslations } from "next-intl/server";

import { SpaceAttentionList } from "@/components/spaces/space-attention-list";
import { listSpaceConfirmationActivity } from "@/lib/spaces/attention";
import { getDb } from "@/lib/db/client";
import { ActivityFeed } from "@/components/activity/activity-feed";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { PageHeader } from "@/components/ui/page-header";
import {
  ACTIVITY_ACTOR_TYPES,
  ACTIVITY_FEED_KINDS,
  getActivityFeedPage,
} from "@/lib/queries/activity-feed";
import {
  activityFiltersToQuery,
  normalizeActivityFilters,
  splitAtCursor,
} from "@/lib/activity/activity-view";
import { buildActivityRowLabels } from "@/lib/activity/activity-row-labels";
import { getActivityCursor } from "@/lib/queries/activity-cursor";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import { requireActiveSession } from "@/lib/authz";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("activityFeed");

  return { title: t("title") };
}

export default async function ActivityPage({
  searchParams,
}: {
  searchParams: SearchParams;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [params, t, locale, tCommon] = await Promise.all([
    searchParams,
    getTranslations("activityFeed"),
    getLocale(),
    getTranslations("common"),
  ]);
  const filters = normalizeActivityFilters(params);
  const continuation =
    typeof params.cursor === "string" ? params.cursor : undefined;
  const isContinuation = params.cursor !== undefined;
  const tSpaces = await getTranslations("spaces");
  const initiativeActivity =
    !isContinuation &&
    filters.projectSlug === null &&
    !filters.actorType &&
    !filters.kind &&
    !filters.mine
      ? await listSpaceConfirmationActivity(getDb(), user)
      : [];
  const projects = await getVisibleProjects(user.id, user.role);
  // The dropdown names only projects the reader can already reach, and an
  // unknown slug resolves to no id at all — so the filter drops the feed to
  // empty rather than revealing that the project exists.
  const projectId =
    projects.find((project) => project.slug === filters.projectSlug)?.id ??
    null;
  const [feed, seenThrough] = await Promise.all([
    filters.projectSlug && projectId === null
      ? { rows: [], nextCursor: null, pageExpired: false }
      : getActivityFeedPage(
          { id: user.id, role: user.role },
          {
            projectId,
            actorType: filters.actorType,
            kind: filters.kind,
            mine: filters.mine,
          },
          isContinuation ? continuation || "invalid" : undefined,
        ),
    getActivityCursor(user.id),
  ]);
  const rows = feed.rows;
  const split = splitAtCursor(rows, seenThrough);
  // One millisecond PAST the newest rendered row. A `timestamptz` carries
  // microseconds that a JS `Date` has already floored away, so a cursor set to
  // the row's own millisecond is still strictly less than the row — and the row
  // would stay "unseen" forever after a "mark all as read".
  const newestAt =
    rows.length === 0 || isContinuation
      ? null
      : new Date(rows[0].occurredAt.getTime() + 1).toISOString();

  const labels: ActivityFeedLabels = {
    // Row labels come from the shared builder the Desk also calls (ADR-172 D1).
    ...buildActivityRowLabels(t, ACTIVITY_FEED_KINDS),
    rowCount: t("rowCount"),
    filters: {
      project: t("filters.project"),
      allProjects: t("filters.allProjects"),
      actor: t("filters.actor"),
      allActors: t("filters.allActors"),
      kind: t("filters.kind"),
      allKinds: t("filters.allKinds"),
      mine: t("filters.mine"),
    },
    caughtUp: t("caughtUp"),
    neverLooked: t("neverLooked"),
    markRead: t("markRead"),
    markReadFailed: t("markReadFailed"),
    empty: {
      noProjects: t("empty.noProjects"),
      noRows: t("empty.noRows"),
    },
  };

  function pageHref(cursor?: string): string {
    const query = new URLSearchParams(activityFiltersToQuery(filters));

    if (cursor) query.set("cursor", cursor);

    return query.size ? `/activity?${query.toString()}` : "/activity";
  }

  return (
    <div className="flex w-full flex-col gap-6">
      <PageHeader
        eyebrow={t("eyebrow")}
        subtitle={t("sub")}
        title={t("title")}
      />

      <SpaceAttentionList
        heading={tSpaces("initiative.activity")}
        items={initiativeActivity}
      />
      <ActivityFeed
        actorOptions={ACTIVITY_ACTOR_TYPES.map((actorType) => ({
          value: actorType,
          label: t(`actor.${actorType}`),
        }))}
        divider={split.divider}
        filters={filters}
        hasCursor={seenThrough !== null}
        hasProjects={projects.length > 0}
        kindOptions={ACTIVITY_FEED_KINDS.map((kind) => ({
          value: kind,
          label: labels.kinds[kind],
        }))}
        labels={labels}
        locale={locale}
        newestAt={newestAt}
        now={new Date()}
        projectOptions={projects.map((project) => ({
          slug: project.slug,
          name: project.name,
        }))}
        seen={split.seen}
        totalRows={rows.length}
        unread={split.unread}
      />
      <CursorPager
        firstHref={isContinuation ? pageHref() : undefined}
        labels={{
          ariaLabel: t("title"),
          first: tCommon("firstPage"),
          next: tCommon("nextPage"),
          pageExpired: tCommon("pageExpired"),
        }}
        nextHref={feed.nextCursor ? pageHref(feed.nextCursor) : undefined}
        pageExpired={feed.pageExpired}
      />
    </div>
  );
}
