import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import { notFound } from "next/navigation";

import { EngineeringSpaceView } from "@/components/spaces/engineering-space-view";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { listSpaceInitiatives } from "@/lib/spaces/initiatives";
import { getSpaceWorkDetails } from "@/lib/spaces/overview";
import { spaceUuidSchema } from "@/lib/spaces/schemas";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("spaces");

  return { title: t("engineeringSpace") };
}

export default async function EngineeringSpacePage({
  params,
}: {
  params: Promise<{ spaceId: string }>;
}): Promise<ReactElement> {
  const user = await requireActiveSession();
  const { spaceId } = await params;

  if (!spaceUuidSchema.safeParse(spaceId).success) {
    notFound();
  }

  let details;

  try {
    details = await getSpaceWorkDetails(getDb(), user, spaceId);
  } catch (err) {
    if (isMaisterError(err) && err.code === "PRECONDITION") {
      notFound();
    }
    throw err;
  }

  const initiatives = (
    await listSpaceInitiatives(getDb(), user, spaceId)
  ).items.filter((item) => item.coverageKind === "release_coupled");

  return <EngineeringSpaceView details={details} initiatives={initiatives} />;
}
