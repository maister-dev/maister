import type { Metadata } from "next";
import type { ReactElement } from "react";

import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { notFound } from "next/navigation";

import { SpaceReview } from "@/components/spaces/space-review";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { getSpaceReviewInputs } from "@/lib/spaces/evidence";
import { readSpaceInitiative } from "@/lib/spaces/initiatives";
import { spaceUuidSchema } from "@/lib/spaces/schemas";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("spaces.initiative");

  return { title: t("sectionTitle") };
}

export default async function InitiativePage({
  params,
}: {
  params: Promise<{ spaceId: string; initiativeId: string }>;
}): Promise<ReactElement> {
  const viewer = await requireActiveSession();
  const { spaceId, initiativeId } = await params;

  if (
    !spaceUuidSchema.safeParse(spaceId).success ||
    !spaceUuidSchema.safeParse(initiativeId).success
  )
    notFound();
  const t = await getTranslations("spaces");
  const db = getDb();
  let detail: Awaited<ReturnType<typeof readSpaceInitiative>>;

  try {
    detail = await readSpaceInitiative(db, viewer, spaceId, initiativeId);
  } catch (error) {
    if (isMaisterError(error) && error.code === "PRECONDITION") notFound();
    throw error;
  }
  const reviewInputs = await getSpaceReviewInputs(
    db,
    viewer,
    spaceId,
    initiativeId,
  );

  return (
    <article className="mx-auto grid max-w-5xl gap-6 px-4 py-6 sm:px-8">
      <nav className="flex flex-wrap gap-3 text-sm text-amber">
        <Link href={`/product/spaces/${spaceId}`}>
          {t("initiative.backToSpace")}
        </Link>
        {detail.originDiscussionId && detail.originMessageId ? (
          <Link
            href={`/product/discussions/${detail.originDiscussionId}?anchor=${detail.originMessageId}`}
          >
            {t("initiative.source")}
          </Link>
        ) : null}
      </nav>
      <div>
        <span className="text-xs text-mute">
          {t(`initiative.status.${detail.initiative.status}`)}
        </span>
        <h1 className="m-0 mt-1 text-2xl font-semibold text-ink">
          {detail.initiative.title}
        </h1>
        <p className="mt-3 whitespace-pre-wrap text-sm text-mute">
          {detail.outcomeSummary}
        </p>
      </div>
      <section aria-labelledby="initiative-work">
        <h2 className="mb-2 text-base font-semibold" id="initiative-work">
          {t("proposal.contributions")}
        </h2>
        <ul className="divide-y divide-line">
          {detail.tasks.map((entry) => (
            <li
              key={entry.taskId}
              className="flex items-center justify-between gap-3 py-3 text-sm"
            >
              <Link
                className="text-amber"
                href={`/projects/${entry.projectSlug}/tasks/${entry.number}`}
              >
                {entry.taskKey} · {entry.title}
              </Link>
              <span className="text-xs text-mute">
                {t(`initiative.stage.${entry.stage}`)}
              </span>
            </li>
          ))}
        </ul>
      </section>
      {detail.initiative.coverageKind === "release_coupled" ? (
        <p className="m-0 text-sm text-mute">
          {t(
            detail.releaseSummary?.status === "qualified" &&
              detail.releaseSummary.totalStepCount > 0 &&
              detail.releaseSummary.totalStepCount ===
                detail.releaseSummary.verifiedStepCount
              ? "release.installationVerified"
              : "release.installationNeeded",
          )}{" "}
          <Link
            className="text-amber"
            href={`/spaces/${spaceId}/initiatives/${initiativeId}`}
          >
            {t("release.engineeringDetails")}
          </Link>
        </p>
      ) : null}
      <SpaceReview
        agreementRevision={detail.initiative.currentAgreementRevision}
        basis={detail.reviewBasis}
        initiativeId={initiativeId}
        inputs={reviewInputs}
        reviewGeneration={detail.initiative.currentReviewGeneration}
        spaceId={spaceId}
      />
    </article>
  );
}
