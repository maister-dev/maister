import type { Metadata } from "next";
import type { ReactElement } from "react";
import type { Db } from "@/lib/execution-host/db";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { ResultWorkspace } from "@/components/product-workspace/result-workspace";
import { RunTranscriptHistory } from "@/components/runs/run-transcript-history";
import { requireActiveSession } from "@/lib/authz";
import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  listProductArtifactLinks,
  readPinnedProductArtifact,
} from "@/lib/product-workspace/artifact-read";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("productWorkspace");

  return { title: t("sharedConversation") };
}

export default async function SharedProductRun({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<{ artifact?: string | string[] }>;
}): Promise<ReactElement> {
  const [viewer, { runId }, t] = await Promise.all([
    requireActiveSession(),
    params,
    getTranslations("productWorkspace"),
  ]);

  if (runId.length > 128) notFound();
  let access;

  try {
    await authorizeProjectScratchRun(
      getDb() as Db,
      runId,
      viewer.id,
      "readRepoFiles",
      { allowMissingScratchRowForNonScratch: true },
    );
    access = await authorizePeekRun(viewer.id, runId);
  } catch (error) {
    if (
      isRunUnavailableError(error) ||
      isRunKnowledgeUnavailable(error) ||
      (isMaisterError(error) &&
        ["PRECONDITION", "UNAUTHORIZED"].includes(error.code))
    )
      notFound();
    throw error;
  }
  const { run, canReadTranscript } = access;

  if (
    !canReadTranscript ||
    !run.projectId ||
    run.companyId ||
    run.localPackageId
  )
    notFound();
  const { artifact } = await searchParams;
  const links = await listProductArtifactLinks(runId);

  if (
    typeof artifact === "string" &&
    artifact.length <= 128 &&
    !links.some((link) => link.revisionId === artifact)
  ) {
    const pinned = await readPinnedProductArtifact(runId, artifact);

    if (!pinned) notFound();
    links.unshift(pinned);
  }
  const nativeHref = `/${run.runKind === "scratch" ? "scratch-runs" : "runs"}/${encodeURIComponent(runId)}`;

  return (
    <section className="grid min-w-0 gap-3">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">{t("sharedConversation")}</h1>
        <Link className="text-sm underline" href={nativeHref} prefetch={false}>
          {t("openDiscussion")}
        </Link>
      </header>
      <ResultWorkspace links={links} runId={runId}>
        <RunTranscriptHistory
          defaultMode="compact"
          nodeId={null}
          runId={runId}
          scope="run"
        />
      </ResultWorkspace>
    </section>
  );
}
