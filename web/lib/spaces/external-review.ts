import "server-only";
import type { TokenActor } from "@/lib/tokens/verify";
import type { SpaceDb } from "./access";

import { z } from "zod";

import {
  assertActiveSpaceActorInTx,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
import {
  bindArtifactCriterionEvidence,
  getSpaceReviewInputs,
  readArtifactEvidence,
  readSpaceReviewBasis,
  reviewBasisConflict,
} from "./evidence";
import { queryInput } from "./external";
import { lockSpaceToken } from "./external-authority";
import { spaceFailure } from "./external-http";
import { spaceWrite } from "./external-operation";
import { parseSpaceJson, spaceJson } from "./http";
import { initiativeProgress } from "./initiatives";
import { commitSpaceReview, prepareReviewReadback } from "./review";
import {
  criterionEvidenceSchema,
  reviewDecisionSchema,
} from "./review-contract";

import { getDb } from "@/lib/db/client";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const actions = {
  inputs: ["externalInitiativeReviewInputs", "initiatives:read"],
  evidence: ["externalInitiativeEvidence", "initiatives:evidence"],
  review: ["externalInitiativeReview", "initiatives:review"],
} as const;

async function authorize(tx: SpaceDb, actor: TokenActor, scope: string) {
  const { userId, scopes } = await lockSpaceToken(tx, actor, scope);

  return {
    viewer: {
      ...(await assertActiveSpaceActorInTx(tx, userId)),
      knowledgeTokenId: actor.tokenId,
    },
    scopes,
  };
}
export function reviewResponse(
  request: Request,
  params: { spaceId: string; initiativeId: string },
  action: keyof typeof actions,
) {
  const [endpoint, scopeLabel] = actions[action];

  return handleOwnedExt(
    request,
    {
      publicCredentials: ["P"],
      method: request.method,
      endpoint,
      scopeLabel,
      ...(action !== "inputs" ? { successAuditInWork: true } : {}),
    },
    async ({ actor }) => {
      const { spaceId, initiativeId } = z
        .strictObject({ spaceId: z.uuid(), initiativeId: z.uuid() })
        .parse(params);

      z.strictObject({}).parse(queryInput(request));
      const db = getDb();

      if (action === "inputs")
        return db.transaction(
          async (tx) => {
            const { viewer, scopes } = await authorize(tx, actor, scopeLabel);
            const {
              scopeGeneration,
              agreementRevision,
              reviewGeneration,
              criteria,
              holds,
              allowedActions,
            } = await initiativeProgress(
              tx,
              viewer,
              scopes,
              spaceId,
              initiativeId,
            );
            const { candidates } = await getSpaceReviewInputs(
              tx,
              viewer,
              spaceId,
              initiativeId,
            );
            const basis = await readSpaceReviewBasis(
              tx,
              viewer,
              spaceId,
              initiativeId,
            );

            return spaceJson({
              scopeGeneration,
              agreementRevision,
              reviewGeneration,
              criteria,
              holds,
              allowedActions,
              candidates,
              ...(basis ? { reviewBasisId: basis.reviewBasisId } : {}),
              evidenceIds: basis?.evidence.map((item) => item.evidenceId) ?? [],
            });
          },
          { isolationLevel: "repeatable read" },
        );
      const { expectedScopeGeneration, ...input } = z
        .looseObject({ expectedScopeGeneration: z.int().positive() })
        .parse(await parseSpaceJson(request));
      const review =
        action === "review" ? reviewDecisionSchema.parse(input) : null;
      const evidence =
        action === "evidence" ? criterionEvidenceSchema.parse(input) : null;
      const readback = review
        ? await prepareReviewReadback(
            db,
            (await db.transaction((tx) => authorize(tx, actor, scopeLabel)))
              .viewer,
            spaceId,
            initiativeId,
            review,
          )
        : null;

      return db.transaction(async (tx) => {
        const { viewer } = await authorize(tx, actor, scopeLabel);

        return spaceWrite(
          tx,
          actor,
          request,
          review ? "externalInitiativeReview" : "externalInitiativeEvidence",
          { expectedScopeGeneration, ...(review ?? evidence) },
          async (claim) => {
            const { space } = await requireSpaceRole(
              tx,
              spaceId,
              viewer.id,
              "reader",
              { forUpdate: true },
            );

            if (space.scopeGeneration !== expectedScopeGeneration)
              reviewBasisConflict("scope_generation_mismatch");
            if (review) {
              const receipt = await commitSpaceReview(
                tx,
                viewer,
                spaceId,
                initiativeId,
                review,
                claim.nativeKey,
                readback,
              );

              return {
                nativeKind: "initiative_review",
                nativeId: receipt.decisionId,
                status: "stored",
                httpStatus: 200,
                spaceProof: {
                  spaceId,
                  initiativeId,
                  basisId: receipt.reviewBasisId,
                  projects: [],
                },
              };
            }
            if (!evidence) throw spaceNotFound();
            const basisId = await bindArtifactCriterionEvidence(
              tx,
              viewer,
              spaceId,
              initiativeId,
              evidence,
            );
            const source = await readArtifactEvidence(
              tx,
              viewer,
              evidence.artifactRevisionId,
            );

            if (!source?.current)
              reviewBasisConflict("evidence_missing_or_stale");

            return {
              nativeKind: "initiative_evidence",
              nativeId: basisId,
              status: "stored",
              httpStatus: 200,
              spaceProof: {
                spaceId,
                initiativeId,
                basisId,
                projects: [source.projectId],
              },
            };
          },
        );
      });
    },
    (error) => spaceFailure(error, endpoint),
  );
}
