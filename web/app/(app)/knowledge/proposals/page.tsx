import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";
import {
  KnowledgeHeader,
  KnowledgeOwner,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { requireActiveSession } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { getDb } from "@/lib/db/client";
import { listKnowledgeProposals } from "@/lib/brain/knowledge-proposal-read";
import {
  knowledgeOwnerChoices,
  knowledgeOwnerValue,
} from "@/lib/brain/knowledge-ui";
import {
  knowledgeReviewPageQuery,
  knowledgePageParams,
  knowledgeContinuationHref,
} from "@/lib/brain/knowledge-page-query";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("proposals") };
}

export default async function KnowledgeProposalsPage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [t, tCommon] = await Promise.all([
    getTranslations("knowledge"),
    getTranslations("common"),
  ]);
  const tReviews = await getTranslations("inbox.reviews");
  const query = knowledgePageParams(await searchParams, ["cursor"]);
  const cursor = parseBrowserPageCursor(query.getAll("cursor"));

  query.delete("cursor");
  const input = knowledgeReviewPageQuery(query);
  const principal = { kind: "user" as const, userId: user.id };
  const db = getDb();
  const [page, owners, proposalOwners] = await Promise.all([
    readBrowserCursorPage(cursor, () =>
      listKnowledgeProposals(db, principal, { ...input, cursor: cursor.value }),
    ),
    knowledgeOwnerChoices(db, principal, "knowledge:review"),
    knowledgeOwnerChoices(db, principal, "knowledge:propose"),
  ]);

  return (
    <>
      <KnowledgeHeader title={t("proposals")}>
        <Link href="/inbox?kind=knowledge#knowledge-memory">
          {tReviews("link")}
        </Link>
        {proposalOwners.length > 0 ? (
          <Link href="/knowledge/proposals/new">{t("propose")}</Link>
        ) : null}
      </KnowledgeHeader>
      <ListFilterControls
        applied={{
          owner: input.owner ? knowledgeOwnerValue(input.owner) : "",
          status: input.status ?? "",
        }}
        label={t("proposals")}
        preserveParams={["limit"]}
        selects={[
          {
            key: "owner",
            label: t("owner"),
            options: [
              { value: "", label: t("allAccessible") },
              ...owners.map((owner) => ({
                value: String(owner.value),
                label: owner.projectName ?? t("company"),
              })),
            ],
          },
          {
            key: "status",
            label: t("publication"),
            options: [
              { value: "", label: t("allStates") },
              ...["pending", "accepted", "rejected"].map((state) => ({
                value: String(state),
                label: t(`state.${state}`),
              })),
            ],
          },
        ]}
      />
      {page === null ? null : page.items.length === 0 ? (
        <p className={`${knowledgePanelClass} text-sm text-mute`} role="status">
          {t("emptyProposals")}
        </p>
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-paper">
          {page.items.map((proposal) => (
            <li key={proposal.id} className="p-5">
              <div className="flex flex-wrap justify-between gap-3">
                <Link
                  className="font-semibold text-ink underline"
                  href={`/knowledge/proposals/${encodeURIComponent(proposal.id)}`}
                >
                  {proposal.title}
                </Link>
                <span className="text-sm">{t(`state.${proposal.status}`)}</span>
              </div>
              <p className="mt-2 whitespace-pre-wrap text-sm text-mute">
                {proposal.assertionPreview}
              </p>
              <p className="mt-3 text-xs">
                <KnowledgeOwner owner={proposal.owner} /> ·{" "}
                {t(`state.${proposal.basis}`)}
              </p>
            </li>
          ))}
        </ul>
      )}
      <CursorPager
        firstHref={
          cursor.present
            ? knowledgeContinuationHref("/knowledge/proposals", query)
            : undefined
        }
        labels={{
          ariaLabel: t("proposals"),
          first: tCommon("firstPage"),
          next: tCommon("nextPage"),
          pageExpired: tCommon("pageExpired"),
        }}
        nextHref={
          page?.nextCursor
            ? knowledgeContinuationHref(
                "/knowledge/proposals",
                query,
                page.nextCursor,
              )
            : undefined
        }
        pageExpired={page === null}
      />
    </>
  );
}
