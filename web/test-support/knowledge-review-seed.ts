import type { CreateBrainProposalInput } from "@/lib/brain/proposals";
import type { SeededProject } from "./execution-host-seed";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { eq, sql } from "drizzle-orm";

import { addProjectMember, seedActiveUser } from "./librarian-seed";
import { seedProjectRow } from "./execution-host-seed";

import { createBrainProposal } from "@/lib/brain/proposals";
import { projects } from "@/lib/db/schema";

type ReviewQueue = Readonly<{
  project: SeededProject;
  userId: string;
  expectedIds: readonly string[];
  restrictedId: string;
}>;

function reviewProposal(
  projectId: string,
  userId: string,
  index: number,
): CreateBrainProposalInput {
  return {
    projectId,
    kind: "state",
    evidenceItemIds: [],
    draft: {
      title: `Queue fixture ${index}`,
      path: "docs/review.md",
      content: "Review the current retained source.",
    },
    blastRadius: "low",
    autonomyDecision: "manual",
    actor: { type: "user", id: userId },
  };
}

/** Tie the visible and restricted rows so pagination must apply source access before LIMIT. */
export async function seedProjectReviewQueue(
  db: NodePgDatabase,
  createdAt: Date,
): Promise<ReviewQueue> {
  const project = await seedProjectRow(db);
  const privateProject = await seedProjectRow(db);
  const userId = await seedActiveUser(db, { role: "member" });

  await addProjectMember(db, { projectId: project.id, userId, role: "admin" });
  await db
    .update(projects)
    .set({ brainEnabled: true })
    .where(eq(projects.id, project.id));

  const visible: string[] = [];

  for (let index = 1; index <= 26; index++) {
    const proposal = await createBrainProposal(
      db,
      reviewProposal(project.id, userId, index),
    );

    visible.push(proposal.id);
  }

  const restricted = await createBrainProposal(db, {
    ...reviewProposal(project.id, userId, visible.length + 1),
    sourceRestrictions: [
      { kind: "project_context", projectId: privateProject.id },
    ],
  });
  const ids = [...visible, restricted.id].map((id) => sql`${id}`);

  // The production writer owns authorization and state, but has no clock input.
  await db.execute(sql`
    UPDATE brain_proposals SET created_at = ${createdAt.toISOString()}
    WHERE project_id = ${project.id} AND id IN (${sql.join(ids, sql`, `)})
  `);

  return {
    project,
    userId,
    expectedIds: visible.toSorted().reverse(),
    restrictedId: restricted.id,
  };
}
