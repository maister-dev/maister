import type { Metadata } from "next";
import type { ReactElement } from "react";

import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { notFound, redirect } from "next/navigation";

import { RawDiff } from "@/components/runs/raw-diff";
import { getSessionUser } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";
import {
  isStaleQuestionContext,
  readPinnedStructuredAskContext,
} from "@/lib/services/structured-ask-references";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("structuredAsk");

  return { title: t("context") };
}

export default async function StructuredAskContextPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string; requestId: string }>;
  searchParams: Promise<{
    path?: string;
    startLine?: string;
    endLine?: string;
    representation?: string;
  }>;
}): Promise<ReactElement> {
  const user = await getSessionUser();

  if (!user || user.accountStatus !== "active") redirect("/login");
  if (user.mustChangePassword) redirect("/change-password");
  const { runId, requestId } = await params;
  const selected = await searchParams;
  const result = await readPinnedStructuredAskContext(
    getDb(),
    user.id,
    runId,
    requestId,
    selected,
  ).then((context) => ({ context, stale: false })).catch((error: unknown) => {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") notFound();
    if (isRunKnowledgeUnavailable(error)) return { context: null, stale: false };
    if (isStaleQuestionContext(error)) return { context: null, stale: true };
    throw error;
  });
  const { context, stale } = result;
  const t = await getTranslations("structuredAsk");
  const ref = context?.ref;

  return (
    <main className="mx-auto grid max-w-5xl gap-4 p-4">
      <Link
        className="justify-self-start text-accent underline"
        href={`/runs/${encodeURIComponent(runId)}`}
      >
        {t("backToRun")}
      </Link>
      <h1 className="text-lg font-semibold text-ink">{t("context")}</h1>
      {context && ref ? (
        <>
          <p className="break-all text-sm text-ink-2">
            {ref.kind === "hunk"
              ? t("changeReference", {
                  path: ref.path,
                  start: ref.startLine,
                  end: ref.endLine,
                })
              : ref.path}
          </p>
          {ref.kind === "workspace_file" ? (
            <pre className="max-w-full overflow-auto rounded border border-line p-3 text-sm">
              {context.patch}
            </pre>
          ) : (
            <RawDiff diff={context.patch} />
          )}
        </>
      ) : (
        <p className="text-sm text-mute" role="status">
          {t(stale ? "contextStale" : "contextUnavailable")}
        </p>
      )}
    </main>
  );
}
