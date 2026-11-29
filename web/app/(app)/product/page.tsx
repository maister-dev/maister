import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";

import { requireActiveSession } from "@/lib/authz";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("productWorkspace");

  return { title: t("product") };
}

export default async function ProductHome(): Promise<ReactElement> {
  const user = await requireActiveSession();
  const [t, projects] = await Promise.all([
    getTranslations("productWorkspace"),
    getVisibleProjects(user.id, user.role),
  ]);

  return (
    <div className="grid gap-3 text-ink">
      <h1 className="text-2xl font-semibold">{t("product")}</h1>
      <p className="text-sm text-mute">
        {t(projects.length ? "selectProject" : "noProjects")}
      </p>
      <ul className="grid gap-2">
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
    </div>
  );
}
