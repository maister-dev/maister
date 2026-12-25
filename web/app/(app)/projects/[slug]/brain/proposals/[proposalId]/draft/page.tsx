import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { requireActiveSession } from "@/lib/authz";
import { loadAppliedProposalDraft } from "@/lib/brain/proposal-draft-view";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("brain");

  return { title: t("title") };
}

export default async function ProposalDraftPage({
  params,
}: {
  params: Promise<{ slug: string; proposalId: string }>;
}): Promise<ReactElement> {
  const [{ slug, proposalId }, user] = await Promise.all([
    params,
    requireActiveSession(),
  ]);
  const draft = await loadAppliedProposalDraft(slug, proposalId, user.id);

  if (!draft) notFound();

  const { kind, revision } = draft;
  const [flow, review, knowledge] = await Promise.all([
    getTranslations("flows"),
    getTranslations("inbox.reviews"),
    getTranslations("knowledge"),
  ]);
  const { markdown, content } = revision.body;
  const source =
    typeof markdown === "string"
      ? markdown
      : typeof content === "string"
        ? content
        : JSON.stringify(revision.body, null, 2);
  const query = new URLSearchParams({ proposalKind: "brain", proposalId });

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <Link className="text-sm underline" href={`/knowledge/reviews?${query}`}>
        {review("preview")}
      </Link>
      <div>
        <h1 className="break-words text-2xl font-semibold">{revision.title}</h1>
        <p className="text-sm text-mute">
          {flow(`packageFileKind.${kind}`)} ·{" "}
          {flow(`lifecycle.${revision.lifecycle}`)} · {knowledge("revision")}{" "}
          {revision.revisionNumber}
        </p>
      </div>
      <pre className="max-h-[70vh] overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-paper p-4 text-sm">
        {source}
      </pre>
    </section>
  );
}
