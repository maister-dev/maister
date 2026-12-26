import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { DiscussionView } from "@/components/spaces/discussion-view";
import { requireActiveSession } from "@/lib/authz";
import { loadProductDiscussionPageData } from "@/lib/spaces/discussion-page-view";
import { spaceUuidSchema } from "@/lib/spaces/schemas";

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
  const [user, { discussionId }, search] = await Promise.all([
    requireActiveSession(),
    params,
    searchParams,
  ]);
  const anchorMessageId =
    parseAnchorParam(search.anchor) ?? parseAnchorParam(search.message);
  const data = await loadProductDiscussionPageData(
    user,
    discussionId,
    anchorMessageId,
  );

  if (!data) notFound();

  return (
    <DiscussionView
      key={discussionId}
      anchorMessageId={anchorMessageId ?? null}
      bindableProjects={data.bindableProjects}
      bindableSpaces={data.bindableSpaces}
      initialDetail={data.detail}
      initialHasMoreBefore={data.messagePage.hasMoreBefore}
      initialMessages={data.messagePage.items}
      initialViewerRevision={data.initialViewerRevision}
      scopeProject={data.scopeProject}
      scopeSpace={data.scopeSpace}
      spaceProjects={data.spaceProjects}
      viewerId={user.id}
    />
  );
}
