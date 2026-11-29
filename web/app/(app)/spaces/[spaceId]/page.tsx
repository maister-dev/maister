import type { ReactElement } from "react";

import { notFound } from "next/navigation";

import { EngineeringSpaceView } from "@/components/spaces/engineering-space-view";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { getSpaceWorkDetails } from "@/lib/spaces/overview";
import { spaceUuidSchema } from "@/lib/spaces/schemas";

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

  return <EngineeringSpaceView details={details} />;
}
