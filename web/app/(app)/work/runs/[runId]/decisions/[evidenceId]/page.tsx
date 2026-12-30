import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { readAuthorizedTaskEvidence } from "@/lib/knowledge-learning/project-lessons";
import { decodeRouteParam } from "@/lib/route-params";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge.workspace");

  return { title: t("lessonEvidence") };
}

export default async function TaskLessonEvidencePage({
  params,
}: {
  params: Promise<{ runId: string; evidenceId: string }>;
}): Promise<ReactElement> {
  const [{ runId, evidenceId }, user, t] = await Promise.all([
    params,
    requireActiveSession(),
    getTranslations("knowledge.workspace"),
  ]);
  const evidence = await readAuthorizedTaskEvidence(getDb(), {
    runId,
    userId: user.id,
    evidenceId: decodeRouteParam(evidenceId, "evidenceId"),
  });

  if (!evidence) notFound();

  return (
    <section className="mx-auto grid w-full max-w-4xl gap-4">
      <Link
        className="text-sm text-accent underline"
        href={`/runs/${encodeURIComponent(runId)}?inspector=open`}
      >
        {t("sourceRun")}
      </Link>
      <h1 className="text-lg font-semibold text-ink">{t("lessonEvidence")}</h1>
      <pre
        className="whitespace-pre-wrap break-words rounded-xl border border-line bg-paper p-4 text-sm text-ink"
        data-testid="decision-excerpt"
      >
        {evidence.excerpt}
      </pre>
    </section>
  );
}
