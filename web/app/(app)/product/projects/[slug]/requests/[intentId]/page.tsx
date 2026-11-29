import type { Metadata } from "next";
import type { ReactElement } from "react";

import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { getVisibleProjects } from "@/lib/queries/visible-projects";
import { taskLaunchForUser } from "@/lib/tasks/launch-access";
import { ProductLaunchRequestStatus } from "@/components/product-workspace/launch-request";
import { readTaskLaunchReceipt } from "@/lib/tasks/launch-receipt";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("productWorkspace");

  return { title: t("request") };
}

export default async function ProductLaunchRequest({
  params,
}: {
  params: Promise<{ slug: string; intentId: string }>;
}): Promise<ReactElement> {
  const { slug, intentId } = await params;
  const user = await requireActiveSession();
  const [projects, t] = await Promise.all([
    getVisibleProjects(user.id, user.role),
    getTranslations("productWorkspace"),
  ]);
  const project = projects.find((candidate) => candidate.slug === slug);

  if (!project) notFound();
  const db = getDb();
  const intent = await taskLaunchForUser(db, intentId, user.id).catch(
    (error: unknown) => {
      if (isMaisterError(error) && error.code === "PRECONDITION") notFound();
      throw error;
    },
  );

  if (intent.projectId !== project.id) notFound();
  const receipt = await readTaskLaunchReceipt(db, intent);

  if (receipt.runId) redirect(`/runs/${receipt.runId}`);

  return (
    <section className="grid gap-3 text-ink">
      <Link
        className="text-sm text-mute"
        href={`/product/projects/${slug}`}
        prefetch={false}
      >
        {project.name}
      </Link>
      <h1 className="text-2xl font-semibold">{t("request")}</h1>
      <ProductLaunchRequestStatus initial={receipt} />
    </section>
  );
}
