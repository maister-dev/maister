import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { CompanyGrantForm } from "@/components/brain/company-grant-form";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { listCompanyPrincipalOptions } from "@/lib/company/principal-options";
import { knowledgePageParams } from "@/lib/brain/knowledge-page-query";
import { requireKnowledgeQueryKeys } from "@/lib/brain/knowledge-url";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("grantAccess") };
}

export default async function NewCompanyGrantPage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<ReactElement> {
  const user = await requireGlobalRole("admin");
  const t = await getTranslations("knowledge");
  const params = knowledgePageParams(await searchParams);

  requireKnowledgeQueryKeys(params, ["q"]);
  const q = params.get("q") ?? "";
  const principals = await listCompanyPrincipalOptions(getDb(), user.id, q);

  return (
    <>
      <PageHeader
        className="mb-6"
        eyebrow={
          <Link className="text-sm underline" href="/settings/company-grants">
            {t("grantsBack")}
          </Link>
        }
        subtitle={t("grantSubtitle")}
        title={t("grantAccess")}
      />
      <form
        action="/settings/company-grants/new"
        className="mb-5 flex max-w-4xl items-end gap-3"
        method="get"
      >
        <TextField
          className="min-w-0 flex-1"
          defaultValue={q}
          label={t("searchPrincipal")}
          maxLength={200}
          name="q"
          type="search"
        />
        <Button type="submit" variant="secondary">
          {t("searchAction")}
        </Button>
      </form>
      <CompanyGrantForm key={q} principals={principals} />
    </>
  );
}
