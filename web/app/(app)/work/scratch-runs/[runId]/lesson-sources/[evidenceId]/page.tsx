import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readScratchEvidence } from "@/lib/knowledge-learning/scratch-evidence";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("knowledge.workspace");

  return { title: t("lessonEvidence") };
}

export default async function ScratchLessonSourcePage({
  params,
}: {
  params: Promise<{ runId: string; evidenceId: string }>;
}): Promise<ReactElement> {
  const [{ runId, evidenceId }, user, t] = await Promise.all([
    params,
    requireActiveSession(),
    getTranslations("knowledge.workspace"),
  ]);
  const db = getDb();
  const auth = await authorizeProjectScratchRun(
    db,
    runId,
    user.id,
    "readScratchRun",
  ).catch((error: unknown) => {
    if (isMaisterError(error)) notFound();
    throw error;
  });

  if (!auth.visibility) notFound();
  const selected = evidenceId.startsWith("message:")
    ? { messageId: evidenceId.slice("message:".length) }
    : { resultRevision: Number(evidenceId.slice("result:".length)) };

  if (
    !evidenceId.startsWith("message:") &&
    (!evidenceId.startsWith("result:") ||
      !("resultRevision" in selected) ||
      !Number.isSafeInteger(selected.resultRevision))
  )
    notFound();
  const [evidence] = await db
    .transaction((tx) =>
      readScratchEvidence(
        tx,
        { runId, userId: user.id },
        auth.visibility === "private" ? "personal" : "project",
        selected,
      ),
    )
    .catch((error: unknown) => {
      if (
        isMaisterError(error) &&
        (error.code === "PRECONDITION" || error.code === "UNAUTHORIZED")
      )
        notFound();
      throw error;
    });

  if (!evidence) notFound();

  return (
    <section className="mx-auto grid w-full max-w-4xl gap-4">
      <Link
        className="text-sm text-accent underline"
        href={`/scratch-runs/${encodeURIComponent(runId)}`}
      >
        {t("sourceRun")}
      </Link>
      <h1 className="text-lg font-semibold text-ink">{t("lessonEvidence")}</h1>
      <pre className="whitespace-pre-wrap break-words rounded-xl border border-line bg-paper p-4 text-sm text-ink">
        {evidence.excerpt}
      </pre>
    </section>
  );
}
