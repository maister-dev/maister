import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { ScratchLessonReview } from "@/components/librarian/scratch-lesson-review";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { listPersonalMemory } from "@/lib/librarian/memory";
import { inspectPersonalScratchLesson } from "@/lib/personal-memory/scratch-lessons";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge.workspace");

  return { title: t("lessonReview") };
}

export default async function PersonalScratchLessonPage({
  params,
}: {
  params: Promise<{ runId: string; cardId: string }>;
}): Promise<ReactElement> {
  const [{ runId, cardId }, owner, t] = await Promise.all([
    params,
    requireActiveSession(),
    getTranslations("knowledge.workspace"),
  ]);
  const db = getDb();
  const card = await inspectPersonalScratchLesson(
    db,
    { runId, userId: owner.id },
    cardId,
  ).catch((error: unknown) => {
    if (
      isMaisterError(error) &&
      (error.code === "UNAUTHORIZED" || error.code === "PRECONDITION")
    )
      notFound();
    throw error;
  });
  const items =
    card.status === "pending"
      ? (await listPersonalMemory(owner.id, db)).items
      : [];
  const prefix = "/knowledge/memory/personal";
  const available = items.filter(
    ({ excludedReason }) => excludedReason === null,
  );
  const pages = available
    .filter(({ id }, index) => index < 50 || id === card.targetId)
    .map(({ id, title, content, revision }) => ({
      id,
      label: title ?? content.slice(0, 80),
      revision:
        id === card.targetId ? (card.targetRevision ?? revision) : revision,
    }));

  return (
    <section className="mx-auto grid max-w-4xl gap-4">
      <Link className="text-sm text-amber underline" href={prefix}>
        {t("myMemory")}
      </Link>
      <h1 className="text-lg font-semibold">{card.memory.title}</h1>
      <div className="grid gap-2 rounded-xl border border-line bg-paper p-3">
        <Link
          className="text-sm text-amber underline"
          href={card.evidence.href}
        >
          {t("lessonEvidence")}
        </Link>
        <pre className="whitespace-pre-wrap break-words text-sm">
          {card.evidence.excerpt}
        </pre>
      </div>
      {card.status === "pending" && card.candidateVersion !== null && (
        <ScratchLessonReview
          id={card.id}
          memory={card.memory}
          pages={pages}
          targetId={card.targetId}
          version={card.candidateVersion}
        />
      )}
      {card.status === "accepted" && card.published && (
        <Link
          className="text-sm text-amber underline"
          href={`${prefix}/${encodeURIComponent(card.published)}`}
        >
          {t("openPersonalLesson")}
        </Link>
      )}
      {card.status === "rejected" && (
        <p role="status">{t("lessonDismissed")}</p>
      )}
    </section>
  );
}
