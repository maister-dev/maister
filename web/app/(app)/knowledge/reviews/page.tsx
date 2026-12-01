import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import {
  ClipboardDocumentListIcon,
  InboxIcon,
} from "@heroicons/react/24/outline";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { KnowledgeHeader } from "@/components/brain/knowledge-view";
import { ProposalReviews } from "@/components/inbox/proposal-reviews";
import { buttonRecipe } from "@/components/ui/primitives";
import { requireActiveSession } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { knowledgePageParams } from "@/lib/brain/knowledge-page-query";
import {
  knowledgeOwnerChoices,
  knowledgeOwnerSelection,
} from "@/lib/brain/knowledge-ui";
import { getDb } from "@/lib/db/client";
import {
  readProposalReviewPage,
  parseReviewFilters,
  parseReviewSelector,
} from "@/lib/queries/knowledge-memory-reviews";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("reviewWorkspace") };
}

export default async function KnowledgeReviewPage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("knowledge");
  const params = knowledgePageParams(await searchParams, ["cursor"]);
  const cursor = parseBrowserPageCursor(params.getAll("cursor"));
  const owner = knowledgeOwnerSelection(params.get("owner") ?? undefined);
  const candidate: Record<string, string> = {};

  for (const key of ["kind", "projectId", "companyId", "agentId", "view"]) {
    const value = params.get(key);

    if (value !== null) candidate[key] = value;
  }
  if (cursor.value) candidate.cursor = cursor.value;

  if (owner) {
    delete candidate.projectId;
    delete candidate.companyId;
  }
  if (owner?.kind === "project") candidate.projectId = owner.projectId;
  if (owner?.kind === "company") candidate.companyId = owner.companyId;
  const { limit, ...filters } = parseReviewFilters(candidate);
  const proposalId = params.get("proposalId");
  const initial = proposalId
    ? parseReviewSelector({
        kind: params.get("proposalKind") ?? params.get("kind"),
        id: proposalId,
      })
    : undefined;
  const db = getDb();
  const [{ page, pageExpired }, owners] = await Promise.all([
    readProposalReviewPage(db, user.id, { ...filters, limit }, cursor),
    knowledgeOwnerChoices(
      db,
      { kind: "user", userId: user.id },
      "knowledge:read",
    ),
  ]);
  const selectedOwner =
    owners.find(({ owner: choice }) =>
      choice.kind === "project"
        ? choice.projectId === filters.projectId
        : choice.companyId === filters.companyId,
    )?.value ?? "";

  return (
    <>
      <KnowledgeHeader activeTab="reviews" title={t("reviewWorkspace")}>
        <Link
          className={buttonRecipe({ size: "sm", variant: "secondary" })}
          href="/knowledge/proposals"
        >
          <ClipboardDocumentListIcon
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0"
          />
          {t("proposals")}
        </Link>
        <Link
          className={buttonRecipe({ size: "sm", variant: "secondary" })}
          href="/inbox"
        >
          <InboxIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
          {t("inboxLink")}
        </Link>
      </KnowledgeHeader>
      <ProposalReviews
        key={JSON.stringify(filters)}
        workspace
        filters={filters}
        initial={initial}
        ownerFilter={{
          value: selectedOwner,
          label: t("owner"),
          options: [
            { value: "", label: t("allAccessible") },
            ...owners.map((choice) => ({
              value: choice.value,
              label: choice.projectName ?? t("company"),
            })),
          ],
        }}
        page={page}
        pageExpired={pageExpired}
      />
    </>
  );
}
