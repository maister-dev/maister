import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";

import {
  KnowledgeHeader,
  KnowledgeUnavailable,
  knowledgePanelClass,
} from "@/components/brain/knowledge-view";
import { KnowledgeProposalForm } from "@/components/brain/knowledge-proposal-form";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { knowledgeRecordActions } from "@/lib/brain/knowledge-ui";
import { knowledgeReferenceView } from "@/lib/brain/knowledge-ui";
import { listKnowledgeWitnesses } from "@/lib/brain/knowledge-witnesses";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge");

  return { title: t("correctionTitle") };
}

export default async function KnowledgeCorrectionPage({
  params,
}: {
  params: Promise<{ recordId: string }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const t = await getTranslations("knowledge");
  const { recordId } = await params;
  const principal = { kind: "user" as const, userId: user.id };
  const db = getDb();

  const view = await knowledgeReferenceView(async () => {
    const record = await getKnowledgeRecord(db, principal, { recordId });
    const [actions, initialWitnesses] = await Promise.all([
      knowledgeRecordActions(db, principal, record.owner, recordId),
      listKnowledgeWitnesses(db, principal, {
        owner: record.owner,
        limit: 15,
      }).catch(() => []),
    ]);

    return { record, actions, initialWitnesses };
  });

  if (view.state === "unavailable" || !view.value.actions.propose)
    return <KnowledgeUnavailable />;
  const { record, initialWitnesses } = view.value;

  return (
    <>
      <KnowledgeHeader activeTab="browse" title={t("correctionTitle")} />
      {record.assertionTruncated ? (
        <p className={`${knowledgePanelClass} text-sm text-mute`}>
          {t("truncatedCorrection")}
        </p>
      ) : (
        <KnowledgeProposalForm
          initialWitnesses={initialWitnesses}
          owners={[]}
          record={record}
        />
      )}
    </>
  );
}
