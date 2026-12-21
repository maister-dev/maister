import "server-only";
import { z } from "zod";

import { assertActiveSpaceActorInTx } from "./access";
import { queryInput } from "./external";
import { lockSpaceToken } from "./external-authority";
import { spaceFailure } from "./external-http";
import { spaceWrite } from "./external-operation";
import { parseSpaceJson, spaceJson } from "./http";
import { directProposalSchema } from "./proposal-contract";
import {
  editProposalInTx,
  getSpaceProposal,
  previewProposalEdit,
  proposalPayload,
} from "./proposals";

import { getDb } from "@/lib/db/client";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const actions = {
  get: "externalInitiativeProposalGet",
  diff: "externalInitiativeProposalDiff",
  edit: "externalInitiativeProposalEdit",
} as const;

export function proposalResponse(
  request: Request,
  params: { discussionId: string; proposalId: string },
  action: keyof typeof actions,
) {
  const endpoint = actions[action];
  const scopeLabel =
    action === "get" ? "initiatives:read" : "initiatives:propose";

  return handleOwnedExt(
    request,
    {
      publicCredentials: ["P"],
      method: request.method,
      endpoint,
      scopeLabel,
      ...(action === "edit" ? { successAuditInWork: true } : {}),
    },
    async ({ actor }) => {
      const { discussionId, proposalId } = z
        .strictObject({ discussionId: z.uuid(), proposalId: z.uuid() })
        .parse(params);
      const raw = action === "get" ? undefined : await parseSpaceJson(request);

      return getDb().transaction(async (tx) => {
        const { userId } = await lockSpaceToken(tx, actor, scopeLabel);
        const viewer = {
          ...(await assertActiveSpaceActorInTx(tx, userId)),
          knowledgeTokenId: actor.tokenId,
        };
        const project = async (revision?: number) => {
          const result = await getSpaceProposal(
            tx,
            viewer,
            discussionId,
            proposalId,
            revision,
          );

          return {
            proposalId,
            head: String(result.revision),
            scopeGeneration: result.scopeGeneration,
            contextEpoch: result.contextEpoch,
            payload: proposalPayload(result),
            ...(result.linkedInitiative
              ? { initiativeId: result.linkedInitiative.id }
              : {}),
          };
        };

        if (action === "get") {
          const { revision } = z
            .strictObject({
              revision: z.coerce
                .number()
                .int()
                .positive()
                .max(2147483647)
                .optional(),
            })
            .parse(queryInput(request));

          return spaceJson(await project(revision));
        }
        z.strictObject({}).parse(queryInput(request));
        const body = directProposalSchema.parse(raw);

        if (action === "diff")
          return spaceJson(
            await previewProposalEdit(
              tx,
              viewer,
              discussionId,
              proposalId,
              body,
            ),
          );

        return spaceWrite(
          tx,
          actor,
          request,
          "externalInitiativeProposalEdit",
          body,
          async () => {
            const { revision, messageId } = await editProposalInTx(
              tx,
              viewer,
              discussionId,
              proposalId,
              body,
            );

            return {
              nativeKind: "proposal",
              nativeId: proposalId,
              status: "stored",
              revision,
              httpStatus: 200,
              spaceProof: {
                discussionId,
                messageId,
                proposalId,
                proposalRevision: revision,
                projects: [],
              },
            };
          },
          project,
        );
      });
    },
    (error) => spaceFailure(error, endpoint),
  );
}
