import { z } from "zod";

import { normalizeKnowledgeTag } from "./paths";

import { postgresTextSchema } from "@/lib/text-schema";

const portableLabel = postgresTextSchema.regex(/^[^\[\]\p{Cc}\p{Cs}]*$/u);

export const knowledgePageTagSchema = postgresTextSchema
  .min(1)
  .max(64)
  .transform(normalizeKnowledgeTag)
  .pipe(portableLabel.min(1).max(64));

export const knowledgePageAliasSchema = postgresTextSchema
  .min(1)
  .max(256)
  .transform((alias) => alias.trim().normalize("NFC"))
  .pipe(portableLabel.min(1).max(256));

// Revision readers must also accept historical values written before portable metadata existed.
export const retainedPageMetadataSchema = z.object({
  content: z.string(),
  frontmatter: z.string().nullable(),
  tags: z.array(z.string()).nullable(),
  aliases: z.array(z.string()).nullable(),
});
