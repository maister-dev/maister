import "server-only";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { assertActiveSpaceActorInTx, spaceNotFound } from "./access";
import {
  confirmSpaceProposal,
  amendSpaceInitiative,
  previewSpaceProposal,
  previewSpaceAmendment,
} from "./confirm";
import { queryInput } from "./external";
import { lockSpaceToken } from "./external-authority";
import { spaceFailure } from "./external-http";
import { parseSpaceJson, spaceJson, requireSpaceIdempotencyKey } from "./http";
import {
  directProposalSchema,
  spaceProposalItemSchema,
} from "./proposal-contract";
import { parsePositiveRevision } from "./initiative-http";

import { getDb } from "@/lib/db/client";
import { spaceProposals, spaceProposalRevisions } from "@/lib/db/schema";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import { recordRequiredTokenAudit } from "@/lib/tokens/ext-handler";
import {
  operationKey,
  qualifiedNativeKey,
} from "@/lib/tokens/external-operation-key";

function published({
  initiativeId,
  agreementRevision,
  confirmationId,
  tasks,
  edges,
  version,
}: Awaited<ReturnType<typeof confirmSpaceProposal>>) {
  return spaceJson({
    version: version ?? 1,
    initiativeId,
    agreementRevision,
    confirmationId,
    tasks,
    edges,
  });
}
const actions = {
  preview: "externalInitiativeConfirmPreview",
  confirm: "externalInitiativeConfirm",
  amendPreview: "externalInitiativeAmendPreview",
  amend: "externalInitiativeAmend",
} as const;
const selection = directProposalSchema
  .omit({ payload: true })
  .extend({ taskPublications: z.array(spaceProposalItemSchema).max(100) });
const amendment = selection.extend({
  proposalId: z.uuid(),
  agreementRevision: z.int().positive(),
});
const consent = { previewId: z.string().min(1).max(256) };

type Address =
  | { discussionId: string; proposalId: string }
  | { spaceId: string; initiativeId: string };
export function agreementResponse(
  request: Request,
  params: Address,
  action: keyof typeof actions,
) {
  const endpoint = actions[action];
  const scopeLabel = "initiatives:confirm";
  const preview = action === "preview" || action === "amendPreview";

  return handleOwnedExt(
    request,
    {
      publicCredentials: ["P"],
      method: "POST",
      endpoint,
      scopeLabel,
      ...(preview ? {} : { successAuditInWork: true }),
    },
    async ({ actor }) => {
      z.strictObject({}).parse(queryInput(request));
      const raw = await parseSpaceJson(request);
      const key = () =>
        qualifiedNativeKey(actor.tokenId, {
          kind: endpoint,
          version: 1,
          destination: new URL(request.url).pathname,
          key: operationKey.parse(requireSpaceIdempotencyKey(request)),
        });
      const body =
        "spaceId" in params
          ? (preview ? amendment : amendment.extend(consent)).parse(raw)
          : (preview ? selection : selection.extend(consent)).parse(raw);
      const proposalId =
        "proposalId" in params
          ? z.uuid().parse(params.proposalId)
          : amendment.shape.proposalId.parse(
              "proposalId" in body ? body.proposalId : null,
            );
      const expectedRevision = parsePositiveRevision(body.expectedHead);

      return getDb().transaction(async (tx) => {
        const { userId } = await lockSpaceToken(tx, actor, scopeLabel);
        const viewer = {
          ...(await assertActiveSpaceActorInTx(tx, userId)),
          knowledgeTokenId: actor.tokenId,
        };
        const [row] = await tx
          .select({ payloadDigest: spaceProposalRevisions.payloadDigest })
          .from(spaceProposals)
          .innerJoin(
            spaceProposalRevisions,
            eq(spaceProposalRevisions.proposalId, spaceProposals.id),
          )
          .where(
            and(
              eq(spaceProposals.id, proposalId),
              eq(spaceProposalRevisions.revision, expectedRevision),
              "spaceId" in params
                ? eq(spaceProposals.spaceId, z.uuid().parse(params.spaceId))
                : eq(
                    spaceProposals.discussionId,
                    z.uuid().parse(params.discussionId),
                  ),
            ),
          );

        if (!row) throw spaceNotFound();
        const input = {
          payloadDigest: row.payloadDigest,
          taskPublications: body.taskPublications,
          expectedScopeGeneration: body.expectedScopeGeneration,
          contextEpoch: body.contextEpoch,
        };
        const previewId = () =>
          z
            .strictObject(consent)
            .shape.previewId.parse("previewId" in body ? body.previewId : null);

        if ("spaceId" in params) {
          const change = {
            ...input,
            expectedAgreementRevision: amendment.shape.agreementRevision.parse(
              "agreementRevision" in body ? body.agreementRevision : null,
            ),
            expectedProposalRevision: expectedRevision,
            proposalId,
          };
          const initiativeId = z.uuid().parse(params.initiativeId);

          if (preview)
            return spaceJson(
              await previewSpaceAmendment(
                tx,
                viewer,
                params.spaceId,
                initiativeId,
                change,
              ),
            );

          const response = published(
            await amendSpaceInitiative(
              tx,
              viewer,
              params.spaceId,
              initiativeId,
              { ...change, previewId: previewId() },
              key(),
            ),
          );

          await recordRequiredTokenAudit(
            {
              ...tokenAuditIdentity(actor),
              projectId: null,
              scopeUsed: scopeLabel,
              endpoint,
              method: "POST",
              result: "ok",
              statusCode: response.status,
            },
            tx,
          );

          return response;
        }
        if (preview)
          return spaceJson(
            await previewSpaceProposal(
              tx,
              viewer,
              params.discussionId,
              proposalId,
              { ...input, expectedRevision },
            ),
          );

        const response = published(
          await confirmSpaceProposal(
            tx,
            viewer,
            params.discussionId,
            proposalId,
            { ...input, expectedRevision, previewId: previewId() },
            key(),
          ),
        );

        await recordRequiredTokenAudit(
          {
            ...tokenAuditIdentity(actor),
            projectId: null,
            scopeUsed: scopeLabel,
            endpoint,
            method: "POST",
            result: "ok",
            statusCode: response.status,
          },
          tx,
        );

        return response;
      });
    },
    (error) => spaceFailure(error, endpoint),
  );
}
