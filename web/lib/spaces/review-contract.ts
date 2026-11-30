import { z } from "zod";

const id = z.string().uuid();

export const reviewDecisionSchema = z
  .object({
    reviewBasisId: id,
    decision: z.enum(["accept", "return"]),
    comment: z.string().trim().max(4000).optional(),
    affectedIds: z.array(z.string().min(1).max(128)).max(100).optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.decision === "return" && !input.comment) {
      ctx.addIssue({
        code: "custom",
        path: ["comment"],
        message: "A return requires a comment",
      });
    }
  });

export const criterionEvidenceSchema = z
  .object({
    expectedAgreementRevision: z.number().int().positive(),
    expectedReviewGeneration: z.number().int().positive(),
    criterionIds: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(32)
      .refine((ids) => new Set(ids).size === ids.length),
    artifactRevisionId: id,
  })
  .strict();

export type ReviewDecisionInput = z.infer<typeof reviewDecisionSchema>;
export type CriterionEvidenceInput = z.infer<typeof criterionEvidenceSchema>;
export type ReviewDecisionReceipt = {
  decisionId: string;
  reviewBasisId: string;
  decision: "accept" | "return";
  discussionMessageId: string | null;
  decidedAt: string;
  replayed: boolean;
};
