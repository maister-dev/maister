import type { Metadata } from "next";

import { getTranslations } from "next-intl/server";
import { notFound, redirect } from "next/navigation";

import { getSessionUser, requireProjectActionForUser } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { resolveTaskByKeyRef } from "@/lib/social/task-lookup";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("work");

  return { title: t("title") };
}

export default async function TaskByKeyPage({
  params,
}: {
  params: Promise<{ taskKey: string }>;
}): Promise<never> {
  const user = await getSessionUser();

  if (!user) redirect("/login");
  const { taskKey } = await params;
  const target = await resolveTaskByKeyRef(taskKey);

  if (!target) notFound();
  try {
    await requireProjectActionForUser(user.id, target.project.id, "readBoard");
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") notFound();
    throw error;
  }

  redirect(
    `/projects/${encodeURIComponent(target.project.slug)}/tasks/${target.task.number}`,
  );
}
