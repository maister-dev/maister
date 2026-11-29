import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { SelectField } from "@/components/ui/select-field";
import { Button } from "@/components/ui/button";
import {
  KnowledgeHeader,
  KnowledgeOwner,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { requireActiveSession } from "@/lib/authz";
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
  const t = await getTranslations("knowledge");
  const tReviews = await getTranslations("inbox.reviews");
  const query = await searchParams;
  const input = knowledgeReviewPageQuery(query);
  const principal = { kind: "user" as const, userId: user.id };
  const db = getDb();
  const [page, owners, proposalOwners] = await Promise.all([
    listKnowledgeProposals(db, principal, input),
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
      <form
        action="/knowledge/proposals"
        className={`${knowledgePanelClass} mb-5 flex flex-wrap items-end gap-3`}
        method="get"
      >
        <SelectField
          aria-label={t("owner")}
          defaultValue={input.owner ? knowledgeOwnerValue(input.owner) : ""}
          name="owner"
          options={[
            { value: "", label: t("allAccessible") },
            ...owners.map((owner) => ({
              value: String(owner.value),
              label: owner.projectName ?? t("company"),
            })),
          ]}
          size="sm"
        />
        <SelectField
          aria-label={t("publication")}
          defaultValue={input.status ?? ""}
          name="status"
          options={[
            { value: "", label: t("allStates") },
            ...["pending", "accepted", "rejected"].map((state) => ({
              value: String(state),
              label: t(`state.${state}`),
            })),
          ]}
          size="sm"
        />
        <Button type="submit" variant="secondary">
          {t("filter")}
        </Button>
      </form>
      {page.items.length === 0 ? (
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
      {page.nextCursor ? (
        <Link
          className="mt-5 inline-block text-sm underline"
          href={knowledgeContinuationHref(
            "/knowledge/proposals",
            knowledgePageParams(query),
            page.nextCursor,
          )}
        >
          {t("next")}
        </Link>
      ) : null}
    </>
  );
}
