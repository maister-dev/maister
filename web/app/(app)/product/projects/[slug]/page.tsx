import type { ReactElement } from "react";

import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export default async function ProductProject({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [{ slug }, projects, t] = await Promise.all([
    params,
    getVisibleProjects(user.id, user.role),
    getTranslations("productWorkspace"),
  ]);
  const project = projects.find((candidate) => candidate.slug === slug);
  if (!project) notFound();
  const access = await requireProjectAction(project.id, "readBoard");
  const canAct = access.role !== "viewer";

  return (
    <div className="grid gap-4 text-ink">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">{project.name}</h1>
        {canAct ? (
          <Link
            prefetch={false}
            className="rounded-md border border-line px-3 py-2 text-sm"
            href={`/product/projects/${slug}/new`}
          >
            {t("newChat")}
          </Link>
        ) : null}
      </header>
    </div>
  );
}
