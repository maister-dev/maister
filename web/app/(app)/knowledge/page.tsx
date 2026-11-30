import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { CursorPager } from "@/components/navigation/cursor-pager";
import { InvalidKeysetCursorError } from "@/lib/keyset-cursor";
import {
  KnowledgeHeader,
  KnowledgeOwner,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { searchKnowledge } from "@/lib/brain/knowledge-search";
import {
  knowledgeOwnerChoices,
  knowledgeOwnerValue,
} from "@/lib/brain/knowledge-ui";
import {
  knowledgeSearchPageQuery,
  knowledgePageParams,
  knowledgeContinuationHref,
} from "@/lib/brain/knowledge-page-query";
import { KNOWLEDGE_KINDS } from "@/lib/brain/record-types";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("title") };
}

export default async function KnowledgePage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [t, tCommon] = await Promise.all([
    getTranslations("knowledge"),
    getTranslations("common"),
  ]);
  const query = await searchParams;
  const input = knowledgeSearchPageQuery(query);
  const principal = { kind: "user" as const, userId: user.id };
  const db = getDb();
  const [page, owners, proposalOwners] = await Promise.all([
    searchKnowledge(db, principal, input).catch((error: unknown) => {
      if (error instanceof InvalidKeysetCursorError && input.cursor)
        return null;
      throw error;
    }),
    knowledgeOwnerChoices(db, principal, "knowledge:read"),
    knowledgeOwnerChoices(db, principal, "knowledge:propose"),
  ]);

  return (
    <>
      <KnowledgeHeader>
        {proposalOwners.length > 0 ? (
          <Link
            href={
              input.owner?.kind === "project"
                ? `/knowledge/proposals/new?${new URLSearchParams({ owner: knowledgeOwnerValue(input.owner) })}`
                : "/knowledge/proposals/new"
            }
          >
            {t("propose")}
          </Link>
        ) : null}
        {user.role === "admin" ? (
          <Link href="/settings/company-grants">{t("companyAccess")}</Link>
        ) : null}
      </KnowledgeHeader>
      <ListFilterControls
        applied={{
          owner: input.owner ? knowledgeOwnerValue(input.owner) : "",
          q: input.q ?? "",
          kind: input.kind ?? "",
          confirmation: input.confirmation ?? "",
          freshness: input.freshness ?? "",
          conflict: input.conflict ?? "",
        }}
        label={t("title")}
        preserveParams={["limit"]}
        search={{ key: "q", label: t("search"), maxLength: 2000 }}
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
            key: "kind",
            label: t("kind"),
            options: [
              { value: "", label: t("allKinds") },
              ...KNOWLEDGE_KINDS.map((kind) => ({
                value: String(kind),
                label: t(`kindValue.${kind}`),
              })),
            ],
          },
          {
            key: "confirmation",
            label: t("confirmation"),
            options: [
              { value: "", label: t("allStates") },
              ...["unconfirmed", "confirmed", "revoked"].map((state) => ({
                value: String(state),
                label: t(`state.${state}`),
              })),
            ],
          },
          {
            key: "freshness",
            label: t("freshness"),
            options: [
              { value: "", label: t("allStates") },
              ...["current", "stale", "unknown"].map((state) => ({
                value: String(state),
                label: t(`state.${state}`),
              })),
            ],
          },
          {
            key: "conflict",
            label: t("conflicts"),
            options: [
              { value: "", label: t("allStates") },
              ...["unresolved", "resolved"].map((state) => ({
                value: String(state),
                label: t(`state.${state}`),
              })),
            ],
          },
        ]}
      />
      {page === null ? null : page.items.length === 0 ? (
        <p className={`${knowledgePanelClass} text-sm text-mute`} role="status">
          {t("empty")}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-paper">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">{t("records")}</caption>
            <thead className="border-b border-line bg-ivory text-xs text-mute">
              <tr>
                {[
                  "titleLabel",
                  "owner",
                  "basis",
                  "confirmation",
                  "freshness",
                ].map((key) => (
                  <th key={key} className="p-3" scope="col">
                    {t(key)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page.items.map((record) => (
                <tr
                  key={record.id}
                  className="border-b border-line last:border-0"
                >
                  <td className="max-w-[44ch] p-3 align-top">
                    <Link
                      className="font-semibold text-ink underline"
                      href={`/knowledge/${encodeURIComponent(record.id)}`}
                    >
                      {record.title}
                    </Link>
                    <p className="mt-1 whitespace-pre-wrap break-words text-xs text-mute">
                      {record.assertionPreview}
                    </p>
                    {record.assertionTruncated ? (
                      <span className="text-xs text-mute">
                        {t("previewTruncated")}
                      </span>
                    ) : null}
                    {record.conflict.state !== "none_known" ? (
                      <p className="mt-2 text-xs text-amber">
                        {t("conflicts")}: {t(`state.${record.conflict.state}`)}
                      </p>
                    ) : null}
                  </td>
                  <td className="p-3 align-top">
                    <KnowledgeOwner owner={record.owner} />
                  </td>
                  <td className="p-3 align-top">
                    {t(`state.${record.basis}`)}
                  </td>
                  <td className="p-3 align-top">
                    {t(`state.${record.confirmationState}`)}
                  </td>
                  <td className="p-3 align-top">
                    {t(`state.${record.freshnessState}`)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CursorPager
        firstHref={
          input.cursor
            ? knowledgeContinuationHref(
                "/knowledge",
                knowledgePageParams(query),
              )
            : undefined
        }
        labels={{
          ariaLabel: t("title"),
          first: tCommon("firstPage"),
          next: tCommon("nextPage"),
          pageExpired: tCommon("pageExpired"),
        }}
        nextHref={
          page?.nextCursor
            ? knowledgeContinuationHref(
                "/knowledge",
                knowledgePageParams(query),
                page.nextCursor,
              )
            : undefined
        }
        pageExpired={page === null}
      />
    </>
  );
}
