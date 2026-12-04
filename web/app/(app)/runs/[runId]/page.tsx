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
  const t = await getTranslations("runsList");

  return { title: t("title") };
}

// The `?file=`-driven workbench pane (FINDING A): the heavy runId-scoped loads
// live in the persistent layout; this child re-renders alone on a `?file=`
// soft-nav. Delegates to the shared run file pane (M35 T3.1).
export default async function RunFilePage({
  params,
  searchParams,
}: PageProps): Promise<ReactElement> {
  const { runId } = await params;
  const file = parseFilePaneFile((await searchParams).file);

  const user = await getSessionUser();

  if (!user) redirect("/login");
  if (file === null) return renderRunFilePane({ runId, file });

  try {
    await authorizeProjectScratchRun(getDb(), runId, user.id, "readRepoFiles", {
      allowMissingScratchRowForNonScratch: true,
      authMode: "session",
    });
  } catch (error) {
    if (
      isRunUnavailableError(error) ||
      (isMaisterError(error) && error.code === "UNAUTHORIZED")
    ) {
      notFound();
    }
    throw error;
  }

  return renderRunFilePane({ runId, file });
}
