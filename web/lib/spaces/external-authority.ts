import "server-only";
import type { TokenActor } from "@/lib/tokens/verify";
import type { SpaceDb } from "./access";

import { eq } from "drizzle-orm";
import { z } from "zod";

import {
  lockProjectWriteGrantAllowArchived,
  requireSpaceRole,
  spaceNotFound,
} from "./access";

import { projectTokens } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { classifyPublicCredential } from "@/lib/tokens/verify";

export const spaceGrants = {
  externalInitiativeEvidence: "initiatives:evidence",
  externalInitiativeReview: "initiatives:review",
  externalInitiativeProposalEdit: "initiatives:propose",
  externalSpaceDiscussionCreate: "spaces:discuss",
  externalSpaceDiscussionAppend: "spaces:discuss",
  externalSpaceDiscussionBind: "spaces:discuss",
  externalSpaceDiscussionStop: "spaces:discuss",
  externalSpaceRelationCreate: "spaces:relations",
  externalSpaceRelationDelete: "spaces:relations",
  externalSpaceReferenceLink: "spaces:relations",
  externalSpaceReferenceUnlink: "spaces:relations",
  externalSpaceCreate: "spaces:manage",
  externalSpaceRename: "spaces:manage",
  externalSpaceRetire: "spaces:manage",
  externalSpaceRestore: "spaces:manage",
  externalSpaceMemberInvite: "spaces:members",
  externalSpaceMemberRole: "spaces:members",
  externalSpaceMemberRemove: "spaces:members",
  externalSpaceProjectEnroll: "spaces:projects",
  externalSpaceProjectWithdraw: "spaces:projects",
} as const;
export type SpaceOperation = keyof typeof spaceGrants;
export const spaceProof = z.strictObject({
  spaceId: z.string().uuid().optional(),
  initiativeId: z.uuid().optional(),
  basisId: z.uuid().optional(),
  discussionId: z.string().uuid().optional(),
  proposalId: z.uuid().optional(),
  proposalRevision: z.int().positive().optional(),
  messageId: z.string().uuid().optional(),
  endpoints: z.array(z.string().uuid()).length(2).optional(),
  reference: z
    .strictObject({
      refKind: z.enum(["discussion", "knowledge", "task", "artifact"]),
      targetId: z.string().min(1).max(256),
      projectId: z.string().nullable(),
      targetRevision: z.number().nullable(),
    })
    .optional(),
  projects: z.array(z.string().uuid()).max(50),
});
export type SpaceProof = z.infer<typeof spaceProof>;

export async function lockSpaceToken(
  tx: SpaceDb,
  actor: TokenActor,
  scope: string,
) {
  const [token] = await tx
    .select()
    .from(projectTokens)
    .where(eq(projectTokens.id, actor.tokenId))
    .for("share");

  if (
    !token ||
    !actor.ownerUserId ||
    actor.ownerUserId !== token.owner_user_id ||
    classifyPublicCredential(token) !== "P" ||
    token.revoked_at ||
    (token.expires_at && token.expires_at.getTime() <= Date.now()) ||
    !tokenHasScope(token.scopes, scope)
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current personal token grant required",
    );

  return { userId: actor.ownerUserId, scopes: token.scopes };
}

export async function lockEnrollment(
  tx: SpaceDb,
  userId: string,
  projectId: string,
  withdraw: boolean,
) {
  const check = withdraw
    ? lockProjectWriteGrantAllowArchived
    : lockProjectWriteGrant;

  if (!(await check(tx, projectId, userId, ["manageMembers"])))
    throw spaceNotFound();
}
export async function checkSpaceReceipt(
  tx: SpaceDb,
  actor: TokenActor,
  kind: SpaceOperation,
  proof?: SpaceProof,
) {
  if (!proof || !actor.ownerUserId) throw spaceNotFound();
  const userId = actor.ownerUserId;

  if (
    kind === "externalInitiativeEvidence" ||
    kind === "externalInitiativeReview"
  ) {
    if (!proof.spaceId || !proof.initiativeId || !proof.basisId)
      throw spaceNotFound();
    const { assertActiveSpaceActorInTx } = await import("./access");
    const { readAuthorizedInitiativeAgreement, readBasisEvidence } =
      await import("./evidence");
    const { spaceReviewBases } = await import("@/lib/db/schema");
    const viewer = {
      ...(await assertActiveSpaceActorInTx(tx, userId)),
      knowledgeTokenId: actor.tokenId,
    };
    const [basis] = await tx
      .select()
      .from(spaceReviewBases)
      .where(eq(spaceReviewBases.id, proof.basisId));

    if (!basis || basis.initiativeId !== proof.initiativeId)
      throw spaceNotFound();
    const { initiative, memberRole, agreement } =
      await readAuthorizedInitiativeAgreement(
        tx,
        viewer,
        proof.spaceId,
        proof.initiativeId,
        { forUpdate: true, agreementRevision: basis.agreementRevision },
      );

    if (
      kind === "externalInitiativeReview" &&
      initiative.ownerUserId !== userId
    )
      throw spaceNotFound();
    if (kind === "externalInitiativeEvidence" && memberRole === "reader")
      throw spaceNotFound();
    for (const id of [...agreement.participatingProjectIds].sort()) {
      if (
        !(await lockProjectWriteGrant(
          tx,
          id,
          userId,
          kind === "externalInitiativeReview"
            ? ["readRepoFiles"]
            : proof.projects.includes(id)
              ? ["readRepoFiles", "editTask"]
              : ["readBoard"],
        ))
      )
        throw spaceNotFound();
    }
    if (!(await readBasisEvidence(tx, viewer, basis)).complete)
      throw spaceNotFound();

    return;
  }
  if (proof.discussionId) {
    const { assertActiveSpaceActorInTx } = await import("./access");
    const { authorizeDiscussionAccessInTx, listSpaceDiscussionMessages } =
      await import("./conversations");
    const user = {
      ...(await assertActiveSpaceActorInTx(tx, userId)),
      knowledgeTokenId: actor.tokenId,
    };
    const access = await authorizeDiscussionAccessInTx(
      tx,
      user,
      proof.discussionId,
      { forUpdate: true },
    );

    if (!access.canSend && kind !== "externalSpaceDiscussionBind")
      throw spaceNotFound();
    if (kind === "externalInitiativeProposalEdit") {
      if (!proof.proposalId || !proof.proposalRevision) throw spaceNotFound();
      const { getSpaceProposal } = await import("./proposals");
      const prior = await getSpaceProposal(
        tx,
        user,
        proof.discussionId,
        proof.proposalId,
        proof.proposalRevision,
      );

      if (!prior.canConfirm) throw spaceNotFound();
    }
    if (proof.messageId) {
      const page = await listSpaceDiscussionMessages(
        tx,
        user,
        proof.discussionId,
        { anchorMessageId: proof.messageId, limit: 3 },
      );

      if (!page.items.some((m) => m.id === proof.messageId && !m.restricted))
        throw spaceNotFound();
    }

    return;
  }
  if (!proof.spaceId) throw spaceNotFound();
  const { lockedUsers } = await requireSpaceRole(
    tx,
    proof.spaceId,
    userId,
    proof.endpoints ? "contributor" : "owner",
    { forUpdate: true },
  );

  if (proof.endpoints || proof.reference) {
    const { relationTasks, referenceTarget } =
      await import("./external-relations");

    if (proof.endpoints)
      await relationTasks(tx, userId, proof.spaceId, proof.endpoints);
    if (proof.reference)
      await referenceTarget(
        tx,
        lockedUsers.get(userId)!,
        actor,
        proof.spaceId,
        proof.reference,
        { mode: "receipt" },
      );
  }
  if (proof.projects.length) {
    await lockSpaceToken(tx, actor, "spaces:projects");
    for (const id of proof.projects)
      await lockEnrollment(
        tx,
        userId,
        id,
        kind === "externalSpaceProjectWithdraw",
      );
  }
}
