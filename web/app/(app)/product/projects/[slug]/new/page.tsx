import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { ScratchLauncher } from "@/components/scratch/scratch-launcher";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export default async function ProjectConversationDraft({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const { slug } = await params;
  const [projects, t] = await Promise.all([
    getVisibleProjects(user.id, user.role),
    getTranslations("productWorkspace"),
  ]);
  const project = projects.find((candidate) => candidate.slug === slug);
  if (!project) notFound();
  await requireProjectAction(project.id, "operateScratchRun");

  return (
    <div className="mx-auto flex max-w-[70rem] flex-col gap-5">
      <header>
        <h1 className="text-2xl font-semibold">{t("newChat")}</h1>
        <p className="text-sm text-mute">{project.name}</p>
      </header>
      <ScratchLauncher initialProjectId={project.id} projectConversation />
    </div>
  );
}
