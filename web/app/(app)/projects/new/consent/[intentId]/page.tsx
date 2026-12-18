import type { Metadata } from "next";

import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import { OwnerConsent } from "@/components/projects/remote-registration";
import {
  getSessionUser,
  isPasswordChangeEnforced,
  requireActiveSession,
} from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { reviewConsent } from "@/lib/project-registration-intent";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("projects.remote");

  return { title: t("consentTitle") };
}

export default async function ConsentPage({
  params,
}: {
  params: Promise<{ intentId: string }>;
}) {
  const { intentId } = await params;
  const sessionUser = await getSessionUser();

  if (!sessionUser || sessionUser.accountStatus !== "active") {
    redirect("/login");
  }
  if (isPasswordChangeEnforced(sessionUser)) {
    redirect("/change-password");
  }

  const actor = await requireActiveSession();
  const review = await reviewConsent(getDb(), actor.id, intentId).catch(
    (error: unknown) => {
      if (isMaisterError(error) && error.details?.reason === "source_not_visible")
        notFound();
      throw error;
    },
  );

  return <OwnerConsent review={review} />;
}
