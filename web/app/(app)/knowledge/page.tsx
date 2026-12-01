import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import { PlusIcon, ShieldCheckIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { ListFilterControls } from "@/components/filters/list-filter-controls";
import { NumberedPagination } from "@/components/navigation/numbered-pagination";
import {
  KnowledgeHeader,
  KnowledgeOwner,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { buttonRecipe } from "@/components/ui/primitives";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { searchKnowledgeNumberedPage } from "@/lib/brain/knowledge-search";
import {
  knowledgeOwnerChoices,
  knowledgeOwnerValue,
} from "@/lib/brain/knowledge-ui";
import {
  knowledgeNumberedHref,
  knowledgeSearchPageQuery,
  knowledgePageParams,
} from "@/lib/brain/knowledge-page-query";
import { KNOWLEDGE_KINDS } from "@/lib/brain/record-types";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("title") };
}

function parsePageNumber(raw: string | null): number {
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) return 1;
  const parsed = Number(raw);

  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1;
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
  const query = knowledgePageParams(await searchParams, ["cursor"]);
  const requestedPage = parsePageNumber(query.get("page"));

  query.delete("cursor");
  query.delete("page");
  const input = knowledgeSearchPageQuery(query);
  const principal = { kind: "user" as const, userId: user.id };
  const db = getDb();
  const [page, owners, proposalOwners] = await Promise.all([
    searchKnowledgeNumberedPage(db, principal, input, requestedPage),
    knowledgeOwnerChoices(db, principal, "knowledge:read"),
    knowledgeOwnerChoices(db, principal, "knowledge:propose"),
  ]);

  return (
    <>
      <KnowledgeHeader activeTab="records">
        {proposalOwners.length > 0 ? (
          <Link
            className={buttonRecipe({ size: "sm", variant: "primary" })}
            href={
              input.owner?.kind === "project"
                ? `/knowledge/proposals/new?${new URLSearchParams({ owner: knowledgeOwnerValue(input.owner) })}`
                : "/knowledge/proposals/new"
            }
          >
            <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
            {t("propose")}
          </Link>
        ) : null}
        {user.role === "admin" ? (
          <Link
            className={buttonRecipe({ size: "sm", variant: "secondary" })}
            href="/settings/company-grants"
          >
            <ShieldCheckIcon
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0"
            />
            {t("companyAccess")}
          </Link>
        ) : null}
      </KnowledgeHeader>
      <div className="space-y-4">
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
          resetParams={["page", "cursor"]}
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
        {page.items.length === 0 ? (
          <p
            className={`${knowledgePanelClass} text-[12.5px] text-mute`}
            role="status"
          >
            {t("empty")}
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-line bg-paper shadow-[var(--shadow-sm)]">
            <table className="w-full border-collapse text-left text-[12.5px]">
              <caption className="sr-only">{t("records")}</caption>
              <thead className="border-b border-line bg-ivory">
                <tr className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                  {[
                    "titleLabel",
                    "owner",
                    "basis",
                    "confirmation",
                    "freshness",
                  ].map((key) => (
                    <th key={key} className="px-4 py-3" scope="col">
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
                    <td className="max-w-[44ch] px-4 py-3 align-top">
                      <Link
                        className="font-semibold text-ink underline-offset-2 hover:text-amber hover:underline"
                        href={`/knowledge/${encodeURIComponent(record.id)}`}
                      >
                        {record.title}
                      </Link>
                      <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-mute">
                        {record.assertionPreview}
                      </p>
                      {record.assertionTruncated ? (
                        <span className="text-[11px] text-mute">
                          {t("previewTruncated")}
                        </span>
                      ) : null}
                      {record.conflict.state !== "none_known" ? (
                        <p className="mt-2 font-mono text-[11px] text-amber">
                          {t("conflicts")}:{" "}
                          {t(`state.${record.conflict.state}`)}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 align-top text-ink-2">
                      <KnowledgeOwner owner={record.owner} />
                    </td>
                    <td className="px-4 py-3 align-top text-ink-2">
                      {t(`state.${record.basis}`)}
                    </td>
                    <td className="px-4 py-3 align-top text-ink-2">
                      {t(`state.${record.confirmationState}`)}
                    </td>
                    <td className="px-4 py-3 align-top text-ink-2">
                      {t(`state.${record.freshnessState}`)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <NumberedPagination
          className="justify-end"
          currentPage={page.page}
          hrefForPage={(nextPage) =>
            knowledgeNumberedHref("/knowledge", query, nextPage)
          }
          labels={{
            ariaLabel: t("title"),
            next: tCommon("nextPage"),
            // RAW: `NumberedPagination` interpolates `{page}` itself.
            page: tCommon.raw("pageNumber") as string,
            previous: tCommon("previousPage"),
          }}
          pageCount={page.pageCount}
          surface="inline"
        />
      </div>
    </>
  );
}
