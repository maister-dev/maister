import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { notFound } from "next/navigation";

import { ScratchLauncher } from "@/components/scratch/scratch-launcher";
import { requireActiveSession } from "@/lib/authz";
import { loadProjectConversationDraftView } from "@/lib/product-workspace/conversation-draft-view";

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
  const [user, { slug }, search, t] = await Promise.all([
    requireActiveSession(),
    params,
    searchParams,
    getTranslations("productWorkspace"),
  ]);
  const view = await loadProjectConversationDraftView(user, slug, search);

  if (view.kind === "not_found") notFound();

  const { project, linkedTask, selection, label } = view;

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
