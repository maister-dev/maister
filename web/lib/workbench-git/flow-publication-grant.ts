import { z } from "zod";

import { normalizePublicationOrigin } from "../../../runtime/workspace-publication";

export const flowPublicationGrantSchema = z.strictObject({
  flowRevisionId: z.string().min(1),
  repoIdentity: z.string().min(1),
  targetBranch: z.string().min(1),
  branchTemplate: z.string().nullable(),
});

export type FlowPublicationGrant = z.infer<typeof flowPublicationGrantSchema>;

/** Check the reviewed destination again when another replica delivers the committed command. */
export function authorizedFlowPublication(
  run: { flowPublicationGrant: unknown; flowRevisionId: string | null },
  project: {
    archivedAt: Date | null;
    mainBranch: string;
    repoUrl: string | null;
    publicBranchTemplate: string | null;
  },
  targetBranch: string | null,
): FlowPublicationGrant | null {
  const grant = flowPublicationGrantSchema.safeParse(run.flowPublicationGrant);
  if (
    !grant.success ||
    project.archivedAt ||
    !project.repoUrl ||
    grant.data.flowRevisionId !== run.flowRevisionId ||
    (targetBranch ?? project.mainBranch) !== grant.data.targetBranch ||
    grant.data.branchTemplate !== project.publicBranchTemplate ||
    normalizePublicationOrigin(project.repoUrl) !== grant.data.repoIdentity
  )
    return null;
  return grant.data;
}
