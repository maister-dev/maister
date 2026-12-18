import { z } from "zod";

export const spaceRelationKinds = [
  "blocks",
  "depends_on",
  "parent_of",
  "requires",
  "duplicate_of",
] as const;

const itemId = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const id = z.string().uuid();
const revision = z.number().int().min(1).max(2147483647);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const summary = z
  .object({
    criterionId: itemId,
    summary: z.string().trim().min(1).max(1000),
  })
  .strict();

export const spaceProposalItemSchema = z
  .object({
    itemId,
    projectId: id,
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(4000),
  })
  .strict();

export const spaceProposalEdgeSchema = z
  .object({
    fromItemId: itemId,
    toItemId: itemId,
    kind: z.enum(spaceRelationKinds),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

export function proposalEdgeKey(
  edge: Pick<SpaceProposalEdge, "fromItemId" | "toItemId" | "kind">,
): string {
  return [edge.fromItemId, edge.kind, edge.toItemId].join(":");
}

export const spaceProposalPayloadSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    outcomeSummary: z.string().trim().max(8000),
    coverageKind: z.enum(["deliverable_only", "release_coupled"]),
    criteria: z.array(summary).min(1).max(32),
    items: z.array(spaceProposalItemSchema).min(1).max(100),
    edges: z.array(spaceProposalEdgeSchema).max(100),
  })
  .strict()
  .superRefine((value, ctx) => {
    const criteria = new Set(
      value.criteria.map((criterion) => criterion.criterionId),
    );
    const items = new Set(value.items.map((item) => item.itemId));
    const edges = new Set(value.edges.map(proposalEdgeKey));

    if (
      criteria.size !== value.criteria.length ||
      items.size !== value.items.length ||
      edges.size !== value.edges.length
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Proposal identities must be unique",
      });
    }
    for (const edge of value.edges) {
      if (
        edge.fromItemId === edge.toItemId ||
        !items.has(edge.fromItemId) ||
        !items.has(edge.toItemId)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["edges"],
          message: "A dependency must join distinct proposal items",
        });
      }
      if (proposalEdgeKey(edge).length > 128) {
        ctx.addIssue({
          code: "custom",
          path: ["edges"],
          message: "Dependency identity exceeds the wire limit",
        });
      }
    }
  });

export const directProposalSchema = z.strictObject({
  expectedHead: z.string().regex(/^[1-9][0-9]{0,9}$/),
  expectedScopeGeneration: revision,
  contextEpoch: revision,
  payload: spaceProposalPayloadSchema,
});
export type DirectProposal = z.infer<typeof directProposalSchema>;

export const spaceProposalEnvelopeSchema = z
  .object({
    expectedRevision: revision.nullable(),
    amendsInitiativeId: id.optional(),
    proposal: spaceProposalPayloadSchema,
  })
  .strict();

export const proposalSelectionSchema = z
  .object({
    expectedRevision: revision,
    expectedScopeGeneration: revision,
    contextEpoch: revision,
    payloadDigest: sha256,
    taskPublications: z.array(spaceProposalItemSchema).max(100).optional(),
  })
  .strict();

export const amendmentSelectionSchema = z
  .object({
    expectedAgreementRevision: revision,
    expectedScopeGeneration: revision,
    contextEpoch: revision,
    proposalId: id,
    expectedProposalRevision: revision,
    payloadDigest: sha256,
    taskPublications: z.array(spaceProposalItemSchema).max(100).optional(),
  })
  .strict();

const previewId = z.string().min(1).max(256);

export const spaceProposalConfirmSchema = proposalSelectionSchema.extend({
  previewId,
});
export const spaceInitiativeAmendmentSchema = amendmentSelectionSchema.extend({
  previewId,
});

export const spaceNativeRelationSchema = z
  .object({
    expectedScopeGeneration: z.int().positive(),
    fromTaskId: id,
    toTaskId: id,
    kind: z.enum(spaceRelationKinds),
  })
  .strict();

export const spaceProposalPrompt = `When the person requests initiative work, reply in ordinary text and append one fenced space-proposal JSON block. For an informational question or a request for clarification, omit the block.
The JSON envelope is {"expectedRevision":null,"proposal":{"title":"...","outcomeSummary":"...","coverageKind":"deliverable_only","criteria":[{"criterionId":"c1","summary":"..."}],"items":[{"itemId":"t1","projectId":"selected-project-uuid","title":"...","summary":"..."}],"edges":[]}}.
Use only the selected project IDs. For rollout-dependent outcomes use release_coupled. Each edge has fromItemId, toItemId, kind (blocks, depends_on, parent_of, requires or duplicate_of), and reason. State dependency direction. To revise the current draft, use its revision as expectedRevision and retain stable item and criterion IDs. For an explicit amendment to an agreed initiative, include its amendsInitiativeId from the current context. For independent work, omit that field. Use a new item ID if changing the owning project. Task summaries are text intended for the destination project team. Do not copy restricted source material into a task summary. Confirmations are performed separately by the person.`;

export const spaceProposalOpening = "\n```space-proposal";

export function parseSpaceProposalReply(reply: string): {
  text: string;
  envelope: z.infer<typeof spaceProposalEnvelopeSchema> | null;
} {
  const normalized = reply.startsWith(spaceProposalOpening.slice(1))
    ? `\n${reply}`
    : reply;
  const marker = normalized.indexOf(spaceProposalOpening);

  if (marker === -1) return { text: reply, envelope: null };
  const text = normalized.slice(0, marker).trim();
  const block = normalized.slice(marker + spaceProposalOpening.length);
  const closing = block.lastIndexOf("\n```");

  if (closing < 0 || block.slice(closing + 4).trim())
    return { text, envelope: null };
  try {
    const parsed = spaceProposalEnvelopeSchema.safeParse(
      JSON.parse(block.slice(0, closing)),
    );

    return { text, envelope: parsed.success ? parsed.data : null };
  } catch (error) {
    if (error instanceof SyntaxError) return { text, envelope: null };
    throw error;
  }
}

export type SpaceProposalItem = z.infer<typeof spaceProposalItemSchema>;
export type SpaceProposalPayload = z.infer<typeof spaceProposalPayloadSchema>;
export type SpaceProposalEnvelope = z.infer<typeof spaceProposalEnvelopeSchema>;
export type SpaceProposalEdge = z.infer<typeof spaceProposalEdgeSchema>;
export type SpaceProposalConfirmInput = z.infer<
  typeof spaceProposalConfirmSchema
>;
export type SpaceInitiativeAmendmentInput = z.infer<
  typeof spaceInitiativeAmendmentSchema
>;
export type SpaceProposalDiff = {
  previousRevision: number;
  addedCriteria: string[];
  removedCriteria: string[];
  addedItems: string[];
  updatedItems: string[];
  removedItems: string[];
  addedEdges: string[];
  removedEdges: string[];
  summary: string;
};
export type SpaceProposalConfirmReceipt = {
  initiativeId: string;
  agreementRevision: number;
  confirmationId: string;
  created: boolean;
  version?: 2;
  tasks: {
    itemId: string;
    taskId: string;
    projectId: string;
    taskKey?: string | null;
  }[];
  edges?: {
    fromItemId: string;
    toItemId: string;
    kind: SpaceProposalEdge["kind"];
    relationId: string | null;
  }[];
};
