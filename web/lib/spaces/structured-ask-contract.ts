import { z } from "zod";

import {
  structuredAskNoteSchema,
  structuredAskResponseSchema,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";

export const SPACE_ASK_OPEN = "\n```space-ask";
export const SPACE_ASK_PROMPT =
  'When clarification is needed, append one final fenced space-ask JSON block with {"question":"...","schema":{"kind":"structured_ask","version":1,"sections":[...]}}. Ask one independent round, then stop and await the answer. Ask dependent questions in a later turn. This discussion has no Run worktree. Use a static catalog or a different authorized source instead of repo_files. A reply may contain a proposal or a question.';
export const SPACE_MEDIA_ASK_PROMPT =
  "Structured Ask version 2 is available for this turn. Use it to request a file or image answer, including an optional file alongside a decision. When referencing a file or hunk, supply sourceRunId alongside question and schema, selecting a known Run in this turn's selected projects.";

export const spaceQuestionEnvelope = z.strictObject({
  question: z.string().trim().min(1).max(4000),
  schema: versionedStructuredAskPublicationSchema,
  sourceRunId: z.string().min(1).max(128).optional(),
});

export const spaceQuestionAnswerInput = z.strictObject({
  expectedScopeGeneration: z.number().int().positive(),
  expectedContextEpoch: z.number().int().positive(),
  response: structuredAskResponseSchema,
  additionalNote: structuredAskNoteSchema,
});
export type SpaceQuestion = z.infer<typeof spaceQuestionEnvelope>;
export type SpaceQuestionAnswerInput = z.infer<typeof spaceQuestionAnswerInput>;
export type SpaceQuestionAnswer = {
  response: SpaceQuestionAnswerInput["response"];
  additionalNote: string | null;
  userId: string;
};

export function parseSpaceAskReply(
  reply: string,
  max: number,
): {
  text: string;
  question: SpaceQuestion | null;
} {
  const normalized = reply.startsWith(SPACE_ASK_OPEN.slice(1))
    ? "\n" + reply
    : reply;
  const index = normalized.indexOf(SPACE_ASK_OPEN);

  if (index < 0) return { text: reply, question: null };
  const text = normalized.slice(0, index).trim();
  const block = normalized.slice(index + SPACE_ASK_OPEN.length);
  const last = block.lastIndexOf("\n```");

  if (
    normalized.length > max ||
    last < 0 ||
    block.slice(last + 4).trim() ||
    normalized.includes("\n```space-proposal") ||
    block.includes(SPACE_ASK_OPEN)
  )
    return { text, question: null };

  try {
    const value = spaceQuestionEnvelope.safeParse(
      JSON.parse(block.slice(0, last)),
    );

    return { text, question: value.success ? value.data : null };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;

    return { text, question: null };
  }
}
