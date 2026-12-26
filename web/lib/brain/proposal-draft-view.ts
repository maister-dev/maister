import "server-only";

import { eq } from "drizzle-orm";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { isBrainSchemaApplied } from "@/lib/brain/guard";
import { getBrainProposal } from "@/lib/brain/proposals";
import { getAuthoredCapability } from "@/lib/catalog/authored-service";
import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

export async function loadAppliedProposalDraft(
  slug: string,
  proposalId: string,
) {
  const user = await requireActiveSession();
  const db = getDb();
  const [project] = await db
    .select({ id: projects.id, archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.slug, slug))
    .limit(1);

  if (!project || project.archivedAt) return null;

  try {
    await requireProjectAction(project.id, "readBrain");

    if (!(await isBrainSchemaApplied(db))) return null;

    return await db.transaction(async (tx) => {
      const proposal = await getBrainProposal(tx, project.id, proposalId, {
        type: "user",
        id: user.id,
      });

      if (!proposal.authoredDraftId || proposal.status !== "applied") {
        return null;
      }

      const { capability, revisions } = await getAuthoredCapability({
        projectSlug: slug,
        capId: proposal.authoredDraftId,
        db: tx,
      });
      const { kind } = capability;

      if (
        (kind !== "rule" && kind !== "skill") ||
        kind !== proposal.kind ||
        capability.archivedAt
      ) {
        return null;
      }
      const revision = revisions.find(
        ({ revisionNumber }) => revisionNumber === 1,
      );

      if (!revision) return null;

      return { kind, revision };
    });
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.code === "UNAUTHORIZED" ||
        error.code === "PRECONDITION" ||
        error.code === "CONFIG")
    ) {
      return null;
    }
    throw error;
  }
}
