import { normalizeKnowledgeTag } from "./paths";

import { postgresTextSchema } from "@/lib/text-schema";

export const knowledgePageTagSchema = postgresTextSchema
  .min(1)
  .max(64)
  .transform(normalizeKnowledgeTag)
  .pipe(postgresTextSchema.min(1).max(64));

export const knowledgePageAliasSchema = postgresTextSchema
  .min(1)
  .max(256)
  .transform((alias) => alias.trim().normalize("NFC"))
  .pipe(postgresTextSchema.min(1).max(256));
