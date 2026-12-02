import type { FormSchema } from "@/lib/config.schema";
import type { MediaStructuredAsk, StructuredAsk } from "@/lib/structured-ask";

import { z } from "zod";

import { formSchemaSchema } from "@/lib/config.schema";
import { MaisterError } from "@/lib/errors-core";
import {
  structuredAskSchema,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";

const legacyHumanAskFormSchema = formSchemaSchema
  .extend({ schemaVersion: z.literal(1) })
  .refine(
    (form) =>
      form.kind !== "structured_ask" && !Object.hasOwn(form, "structuredAsk"),
    {
      message: "A tagged form must use the Structured Ask schema",
    },
  );

export const humanAskFormSchema = z.union([
  structuredAskSchema,
  legacyHumanAskFormSchema,
]);
export type HumanAskForm = FormSchema | StructuredAsk;

export function isStructuredAskForm(
  form: HumanAskForm | MediaStructuredAsk,
): form is z.infer<typeof structuredAskSchema> {
  return form.kind === "structured_ask" && "version" in form && form.version === 1;
}

export function storeHumanAskForm(
  form: HumanAskForm | MediaStructuredAsk,
): Record<string, unknown> {
  return form.kind === "structured_ask" ? { structuredAsk: form } : form;
}

export function humanAskSchemaIssues(
  error: z.ZodError,
): readonly z.core.$ZodIssue[] {
  return error.issues.flatMap((issue) => {
    if (issue.code !== "invalid_union" || issue.path[0] !== "schema")
      return [issue];
    const legacy = issue.errors[1] ?? [];

    return legacy.map((detail) => ({
      ...detail,
      path: [...issue.path, ...detail.path],
    }));
  });
}

export const SCOPED_HUMAN_ASK_MAX_BYTES = 64 * 1024;

/** The Human-ask HTTP body and generated MCP input share this form grammar. */
export const humanAskBodySchema = z
  .object({
    question: z.string().min(1).max(10_000),
    schema: humanAskFormSchema.describe(
      "Use Structured Ask v1 with kind, version, and ordered sections for a flat round. Existing schemaVersion:1 forms are supported. Ask dependent questions in separate rounds.",
    ),
    reTriggerMode: z.enum(["agent", "triage"]).default("agent"),
  })
  .strict();

export const askHumanToolInputSchema = humanAskBodySchema.extend({
  slug: z.string(),
  taskId: z.string(),
});

export const versionedTaskHumanAskBodySchema = humanAskBodySchema.extend({
  schema: z.union([versionedStructuredAskPublicationSchema, legacyHumanAskFormSchema]),
});
export const versionedTaskAskHumanToolSchema = versionedTaskHumanAskBodySchema.extend({
  slug: z.string(),
  taskId: z.string(),
});

export const scopedHumanAskBodySchema = humanAskBodySchema
  .omit({ reTriggerMode: true })
  .extend({ requestKey: z.string().min(1).max(128) });
export const versionedScopedHumanAskBodySchema =
  scopedHumanAskBodySchema.extend({
    schema: z.union([versionedStructuredAskPublicationSchema, legacyHumanAskFormSchema]),
  });
export const privateHumanAskBodySchema = versionedScopedHumanAskBodySchema.extend({
  sourceRunId: z.string().min(1).max(128).optional(),
});
export const STRUCTURED_ASK_VERSION_UNAVAILABLE =
  "structured_ask_version_unavailable";

export function parseScopedHumanAsk(
  raw: unknown,
  invalidMessage: string,
): ScopedHumanAskBody {
  const current = scopedHumanAskBodySchema.safeParse(raw);

  if (current.success) return current.data;
  const versioned = versionedScopedHumanAskBodySchema.safeParse(raw);

  if (versioned.success) return versioned.data;

  throw new MaisterError("CONFIG", invalidMessage);
}

export type ScopedHumanAskBody =
  | z.infer<typeof scopedHumanAskBodySchema>
  | z.infer<typeof versionedScopedHumanAskBodySchema>;

export type PrivateHumanAskBody = z.infer<typeof privateHumanAskBodySchema>;

export function isMediaStructuredAsk(
  form: HumanAskForm | MediaStructuredAsk,
): form is MediaStructuredAsk {
  return (
    form.kind === "structured_ask" && "version" in form && form.version === 2
  );
}

export type HumanAskBody = z.infer<typeof humanAskBodySchema>;
