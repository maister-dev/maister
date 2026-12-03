import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import { ArrowLeftIcon, PlusIcon } from "@heroicons/react/24/outline";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { CursorPager } from "@/components/navigation/cursor-pager";
import { PageHeader } from "@/components/ui/page-header";
import { buttonRecipe } from "@/components/ui/primitives";
import {
  KnowledgeDate,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { CompanyGrantRevoke } from "@/components/brain/company-grant-revoke";
import { requireGlobalRole } from "@/lib/authz";
import { parseBrowserPageCursor } from "@/lib/browser-page-cursor";
import { getDb } from "@/lib/db/client";
import { listCompanyGrants } from "@/lib/company/grants";
import { companyGrantPageInputSchema } from "@/lib/company/grant-types";
import {
  knowledgePageParams,
  knowledgeContinuationHref,
} from "@/lib/brain/knowledge-page-query";
import { requireKnowledgeQueryKeys } from "@/lib/brain/knowledge-url";
import { MaisterError } from "@/lib/errors";
import { readBrowserCursorPage } from "@/lib/keyset-cursor";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("grantTitle") };
}

export default async function CompanyGrantsPage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireGlobalRole("admin");
  const t = await getTranslations("knowledge");
  const common = await getTranslations("common");
  const params = knowledgePageParams(await searchParams, ["cursor"]);
  const cursor = parseBrowserPageCursor(params.getAll("cursor"));

  params.delete("cursor");
  requireKnowledgeQueryKeys(params, ["limit"]);
  const limit = params.get("limit");

  if (limit !== null && !/^[1-9][0-9]*$/.test(limit))
    throw new MaisterError("CONFIG", "Invalid company policy page size");
  const parsed = companyGrantPageInputSchema.safeParse({
    limit: limit === null ? undefined : Number(limit),
    cursor: cursor.value,
  });

  if (!parsed.success)
    throw new MaisterError("CONFIG", "Invalid company authority page selector");
  const page = await readBrowserCursorPage(cursor, () =>
    listCompanyGrants(getDb(), user.id, parsed.data),
  );

  return (
    <>
      <PageHeader
        actions={
          <>
            <Link
              className={buttonRecipe({ size: "sm", variant: "secondary" })}
              href="/knowledge"
            >
              <ArrowLeftIcon
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0"
              />
              {t("records")}
            </Link>
            <Link
              className={buttonRecipe({ size: "sm", variant: "primary" })}
              href="/settings/company-grants/new"
            >
              <PlusIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
              {t("grantAccess")}
            </Link>
          </>
        }
        className="mb-6"
        subtitle={t("grantSubtitle")}
        title={t("grantTitle")}
      />
      {page === null ? null : page.items.length === 0 ? (
        <p className={`${knowledgePanelClass} text-[12.5px] text-mute`}>
          {t("noGrants")}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-paper shadow-[var(--shadow-sm)]">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <caption className="sr-only">{t("grantHistory")}</caption>
            <thead className="border-b border-line bg-ivory">
              <tr className="font-mono text-[10px] font-semibold uppercase tracking-[0.12em] text-mute">
                {[
                  "principal",
                  "permission",
                  "createdBy",
                  "createdAt",
                  "revokedAt",
                  "actions",
                ].map((key) => (
                  <th key={key} className="px-4 py-3" scope="col">
                    {t(key)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {page.items.map((grant) => (
                <tr
                  key={grant.id}
                  className="border-b border-line last:border-0"
                >
                  <td className="p-3 align-top">
                    {t(`actor.${grant.principalKind}`)}
                    <span className="mt-1 block max-w-[24ch] break-all font-mono text-xs text-mute">
                      {grant.principalId}
                    </span>
                  </td>
                  <td className="p-3 align-top">
                    {t(`action.${grant.action}`)}
                    {grant.confirmationClasses.length > 0 ? (
                      <p className="mt-2 text-xs text-mute">
                        {grant.confirmationClasses
                          .map((kind) => t(`kindValue.${kind}`))
                          .join(", ")}
                      </p>
                    ) : null}
                    <p className="mt-2 text-xs text-mute">
                      {t("revision")} {grant.revision}
                    </p>
                  </td>
                  <td className="max-w-[20ch] break-all p-3 align-top font-mono text-xs">
                    {grant.createdBy}
                  </td>
                  <td className="p-3 align-top text-xs">
                    <KnowledgeDate value={grant.createdAt} />
                  </td>
                  <td className="max-w-[30ch] p-3 align-top text-xs">
                    {grant.revokedAt === null ? (
                      t("active")
                    ) : (
                      <>
                        <KnowledgeDate value={grant.revokedAt} />
                        <p className="mt-2 whitespace-pre-wrap break-words text-mute">
                          {grant.revocationReason}
                        </p>
                        <p className="mt-2 break-all font-mono text-mute">
                          {grant.revokedBy}
                        </p>
                      </>
                    )}
                  </td>
                  <td className="p-3 align-top">
                    {grant.revokedAt === null ? (
                      <CompanyGrantRevoke
                        grantId={grant.id}
                        revision={grant.revision}
                      />
                    ) : (
                      t("revoked")
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <CursorPager
        className="mt-5"
        firstHref={
          cursor.present
            ? knowledgeContinuationHref("/settings/company-grants", params)
            : undefined
        }
        labels={{
          ariaLabel: t("companyAccess"),
          first: common("firstPage"),
          next: common("nextPage"),
          pageExpired: common("pageExpired"),
        }}
        nextHref={
          page?.nextCursor
            ? knowledgeContinuationHref(
                "/settings/company-grants",
                params,
                page.nextCursor,
              )
            : undefined
        }
        pageExpired={page === null}
      />
    </>
  );
}
