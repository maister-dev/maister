import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import {
  KnowledgeHeader,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { KnowledgeProposalForm } from "@/components/brain/knowledge-proposal-form";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { knowledgeOwnerChoices } from "@/lib/brain/knowledge-ui";
import { listKnowledgeWitnesses } from "@/lib/brain/knowledge-witnesses";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("newProposal") };
}

export default async function NewKnowledgeProposalPage({
  searchParams,
}: {
  searchParams: Promise<{ owner?: string }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("knowledge");
  const db = getDb();
  const principal = { kind: "user" as const, userId: user.id };
  const owners = await knowledgeOwnerChoices(
    db,
    principal,
    "knowledge:propose",
  );
  const { owner } = await searchParams;
  const inherited = owners.find(
    (option) => option.owner.kind === "project" && option.value === owner,
  );
  const initialWitnesses =
    owners.length > 0
      ? await listKnowledgeWitnesses(db, principal, {
          owner: inherited?.owner,
          limit: 15,
        }).catch(() => [])
      : [];

  return (
    <>
      <KnowledgeHeader activeTab="reviews" title={t("newProposal")} />
      {owners.length === 0 ? (
        <p className={`${knowledgePanelClass} text-sm text-mute`}>
          {t("noOwners")}
        </p>
      ) : (
        <KnowledgeProposalForm
          inheritedOwner={inherited}
          initialWitnesses={initialWitnesses}
          owners={owners}
        />
      )}
    </>
  );
}
