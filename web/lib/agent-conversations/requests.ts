import { z } from "zod";

import { questionFields } from "./inputs";

export const expectedVersion = z.string().regex(/^(0|[1-9][0-9]{0,18})$/u);
const identity = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => !id.includes("\0"));
const proof = z.string().min(1).max(2048);
const fresh = z.strictObject({ kind: z.literal("new"), ...questionFields });
const append = z.strictObject({
  kind: z.literal("append"),
  expectedVersion,
  ...questionFields,
});
const retry = z.strictObject({
  kind: z.literal("retry"),
  expectedVersion,
  retryOfTurnId: identity,
});
export const conversationPreviewRequest = z.discriminatedUnion("kind", [
  fresh,
  append.extend({ conversationId: identity }),
  retry.extend({ conversationId: identity }),
]);
export const conversationCreateRequest = z.strictObject({
  intent: fresh,
  proof,
});
export const conversationAppendRequest = z.strictObject({
  intent: z.discriminatedUnion("kind", [append, retry]),
  proof,
});
export type ConversationPreviewRequest = z.infer<
  typeof conversationPreviewRequest
>;
export type ConversationSendRequest = {
  intent: ConversationPreviewRequest;
  proof: string;
};
