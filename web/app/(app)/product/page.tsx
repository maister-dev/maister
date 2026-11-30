import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";

import { CreateSpaceTrigger } from "@/components/spaces/create-space-modal";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import {
  getRailSpacesNavigation,
  listEnrollableProjects,
} from "@/lib/spaces/overview";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("productWorkspace");

  return { title: t("product") };
}

export default async function ProductHome(): Promise<ReactElement> {
  const user = await requireActiveSession();
  const db = getDb();
  const [t, tSpaces, projects, railSpacesNav, enrollableProjects] =
    await Promise.all([
      getTranslations("productWorkspace"),
      getTranslations("spaces"),
      getVisibleProjects(user.id, user.role),
      getRailSpacesNavigation(db, user),
      listEnrollableProjects(db, user),
    ]);
  const hasAny = projects.length > 0 || railSpacesNav.spaces.length > 0;

  return (
    <div className="grid gap-5 text-ink">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="m-0 text-2xl font-semibold">{t("product")}</h1>
        {railSpacesNav.canCreateSpace ? (
          <CreateSpaceTrigger enrollableProjects={enrollableProjects} />
        ) : null}
      </header>

      <p className="m-0 text-sm text-mute">
        {t(hasAny ? "selectProject" : "noProjects")}
      </p>

      {railSpacesNav.spaces.length > 0 ? (
        <section aria-label={tSpaces("spacesHeading")} className="grid gap-2">
          <h2 className="m-0 text-sm font-semibold text-ink">
            {tSpaces("spacesHeading")}
          </h2>
          <ul className="m-0 grid gap-2 p-0 sm:grid-cols-2">
            {railSpacesNav.spaces.map((space) => (
              <li
                key={space.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2"
              >
                <Link
                  className="truncate font-semibold underline decoration-line underline-offset-4 hover:decoration-amber"
                  href={`/product/spaces/${space.id}`}
                  prefetch={false}
                >
                  {space.name}
                </Link>
                <span className="shrink-0 font-mono text-[11px] text-mute">
                  {tSpaces("projectsCount", { count: space.projects.length })}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {projects.length > 0 ? (
        <section
          aria-label={tSpaces("standaloneProjects")}
          className="grid gap-2"
        >
          <h2 className="m-0 text-sm font-semibold text-ink">
            {tSpaces("standaloneProjects")}
          </h2>
          <ul className="m-0 grid gap-2 p-0">
            {projects.map((project) => (
              <li key={project.id}>
                <Link
                  className="font-semibold underline decoration-line underline-offset-4"
                  href={`/product/projects/${project.slug}`}
                  prefetch={false}
                >
                  {project.name}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
