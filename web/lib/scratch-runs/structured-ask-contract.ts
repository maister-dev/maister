import { z } from "zod";

export const scratchQuestionSourceSchema = z.strictObject({
  version: z.literal(1),
  commandId: z.string().uuid(),
  incarnationId: z.string().uuid(),
  assignmentId: z.string().uuid(),
  assignmentEpoch: z.number().int().positive(),
  promptOrdinal: z.number().int().nonnegative(),
  requestKey: z.string().min(1).max(128),
  requestDigest: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ScratchQuestionSource = z.infer<typeof scratchQuestionSourceSchema>;

export const SCRATCH_QUESTION_SCOPE = "hitl:scratch:request";
export const SCRATCH_QUESTION_PREFIX = "scratch-question:";
export const SCRATCH_QUESTION_GUIDANCE =
  "Use the Scratch ask_human tool if a decision is needed. Ask one independent Structured Ask round, then end your turn. Wait for the answer before asking dependent questions.";
