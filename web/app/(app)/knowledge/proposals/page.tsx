import type { Metadata } from "next";
import type { KnowledgePageQuery } from "@/lib/brain/knowledge-page-query";

import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { knowledgePageParams } from "@/lib/brain/knowledge-page-query";
import { knowledgeOwnerSelection } from "@/lib/brain/knowledge-owner-selection";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("proposals") };
}

export default async function KnowledgeProposalsPage({
  searchParams,
}: {
  searchParams: Promise<KnowledgePageQuery>;
}): Promise<never> {
  const query = knowledgePageParams(await searchParams, ["cursor"]);
  const next = new URLSearchParams({ kind: "knowledge" });
  const ownerParam = query.get("owner");

  if (ownerParam) {
    try {
      if (knowledgeOwnerSelection(ownerParam)) {
        next.set("owner", ownerParam);
      }
    } catch {
      // Ignore invalid owner query param on redirect.
    }
  }

  const statusParam = query.get("status");

  if (statusParam === "accepted" || statusParam === "rejected") {
    next.set("view", "history");
  }

  redirect(`/knowledge/reviews?${next.toString()}`);
}
