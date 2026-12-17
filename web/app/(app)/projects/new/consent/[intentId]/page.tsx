import { notFound } from "next/navigation";
import { OwnerConsent } from "@/components/projects/remote-registration";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { reviewConsent } from "@/lib/project-registration-intent";

export default async function ConsentPage({
  params,
}: {
  params: Promise<{ intentId: string }>;
}) {
  const { intentId } = await params;
  const actor = await requireActiveSession();
  try {
    const review = await reviewConsent(getDb(), actor.id, intentId);
    return <OwnerConsent review={review} />;
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "source_not_visible")
      notFound();
    throw error;
  }
}
