import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { ScratchLauncher } from "@/components/scratch/scratch-launcher";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { readProductArtifactTarget } from "@/lib/product-workspace/artifact-target";
import { isMaisterError } from "@/lib/errors";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export default async function ProjectConversationDraft({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ basedOn?: string; target?: string }>;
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
      </header>
      <ScratchLauncher
        initialProjectId={project.id}
        projectConversation
        productSource={selection}
        initialPrompt={
          label ? t("followupPrompt", { target: label }) : undefined
        }
      />
    </div>
  );
}
