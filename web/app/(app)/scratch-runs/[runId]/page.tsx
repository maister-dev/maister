import type { Db } from "@/lib/execution-host/db";
import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { notFound, redirect } from "next/navigation";

import {
  parseFilePaneFile,
  renderRunFilePane,
} from "@/components/runs/run-file-pane";
import { getSessionUser } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";

type PageProps = {
  params: Promise<{ runId: string }>;
  searchParams: Promise<Record<string, string | string[]>>;
};

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("scratch");

  return { title: t("eyebrow") };
}

// The `?file=`-driven workbench pane for a scratch run: the persistent layout
// owns the conversation, inspector, and workbench; this child re-renders alone
// on a `?file=` soft-nav. Delegates to the shared run file pane (M35 T3.1).
export default async function ScratchRunFilePage({
  params,
  searchParams,
}: PageProps): Promise<ReactElement> {
  const { runId } = await params;
  const { file } = await searchParams;

  const user = await getSessionUser();

  if (!user) redirect("/login");

  try {
    await authorizeProjectScratchRun(
      getDb() as unknown as Db,
      runId,
      user.id,
      "readScratchRun",
    );
  } catch (err) {
    if (
      isRunUnavailableError(err) ||
      (isMaisterError(err) && err.code === "UNAUTHORIZED")
    ) {
      notFound();
    }
    throw err;
  }

  return renderRunFilePane({ runId, file: parseFilePaneFile(file) });
}
