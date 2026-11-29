import type { Metadata } from "next";
import type { ReactElement } from "react";

import { and, eq } from "drizzle-orm";
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { notFound } from "next/navigation";

import { ScratchLauncher } from "@/components/scratch/scratch-launcher";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projects as projectRows, tasks } from "@/lib/db/schema";
import { readProductArtifactTarget } from "@/lib/product-workspace/artifact-target";
import { isMaisterError } from "@/lib/errors";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("productWorkspace");

  return { title: t("newChat") };
}

export default async function ProjectConversationDraft({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ basedOn?: string; target?: string; task?: string }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [{ slug }, search] = await Promise.all([params, searchParams]);
  const [projects, t] = await Promise.all([
    getVisibleProjects(user.id, user.role),
    getTranslations("productWorkspace"),
  ]);
  const project = projects.find((candidate) => candidate.slug === slug);

  if (!project) notFound();
  await requireProjectAction(project.id, "operateScratchRun");

  let linkedTask:
    { id: string; number: number; projectKey: string } | undefined;

  if (search.task !== undefined) {
    if (typeof search.task !== "string" || !/^[1-9]\d{0,9}$/.test(search.task))
      notFound();
    const number = Number(search.task);

    if (number > 2_147_483_647) notFound();
    [linkedTask] = await getDb()
      .select({
        id: tasks.id,
        number: tasks.number,
        projectKey: projectRows.taskKey,
      })
      .from(tasks)
      .innerJoin(projectRows, eq(projectRows.id, tasks.projectId))
      .where(and(eq(tasks.projectId, project.id), eq(tasks.number, number)))
      .limit(1);
    if (!linkedTask) notFound();
  }

  const selection =
    typeof search.basedOn === "string" &&
    typeof search.target === "string" &&
    /^[0-9a-f-]{36}$/i.test(search.basedOn) &&
    /^[1-9][0-9]{0,2}$/.test(search.target)
      ? { revisionId: search.basedOn, targetId: search.target }
      : undefined;
  let label: string | undefined;

  if (selection) {
    try {
      const { target } = await readProductArtifactTarget({
        ...selection,
        actorId: user.id,
        projectId: project.id,
      });

      label = target.label;
    } catch (error) {
      if (isMaisterError(error)) notFound();
      throw error;
    }
  }

  return (
    <div className="mx-auto flex max-w-[70rem] flex-col gap-5">
      <header>
        <h1 className="text-2xl font-semibold">{t("newChat")}</h1>
        <p className="text-sm text-mute">{project.name}</p>
        {linkedTask ? (
          <Link
            className="inline-flex rounded-full border border-line px-2 py-1 text-xs text-ink"
            href={`/projects/${slug}/tasks/${linkedTask.number}`}
            prefetch={false}
          >
            {linkedTask.projectKey}-{linkedTask.number}
          </Link>
        ) : null}
      </header>
      <ScratchLauncher
        projectConversation
        initialProjectId={project.id}
        initialPrompt={
          label ? t("followupPrompt", { target: label }) : undefined
        }
        linkedTaskId={linkedTask?.id}
        productSource={selection}
      />
    </div>
  );
}
