import { z } from "zod";

import { knowledgeAccessRestrictionSchema } from "@/lib/company/types";

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !value.includes("\0"));
const pair = { taskId: id, runId: id };
const exception = { taskException: z.literal(true).optional() };
const task = z.strictObject({ kind: z.literal("task"), taskId: id });
const memory = z.strictObject({
  kind: z.literal("memory"),
  noteId: id,
  revisionId: id,
});
const reference = z.discriminatedUnion("kind", [
  task,
  memory,
  z.strictObject({ kind: z.literal("run"), ...pair }),
  z.strictObject({ kind: z.literal("knowledge"), itemId: id, revisionId: id }),
]);

export const conversationScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("general") }),
  task.extend(exception),
  memory,
  z.strictObject({
    kind: z.literal("completed_attempt"),
    ...pair,
    ...exception,
  }),
  z.strictObject({ kind: z.literal("settled_run"), ...pair, ...exception }),
  z.strictObject({
    kind: z.literal("comparison"),
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    pairs: z.array(z.strictObject(pair)).min(1).max(20),
  }),
]);

export const questionFields = {
  question: z
    .string()
    .refine((s) => /\S/u.test(s) && !s.includes("\0") && [...s].length <= 4000),
  scope: conversationScope,
  references: z
    .array(reference)
    .max(24)
    .refine(
      (refs) =>
        new Set(refs.map((ref) => JSON.stringify(ref))).size === refs.length,
    ),
};

export function taskExceptionId(scope: ConversationScope): string | null {
  return "taskId" in scope && scope.taskException ? scope.taskId : null;
}

export const conversationEnvelope = z
  .strictObject({
    version: z.literal(1),
    kind: z.enum(["new", "append", "retry"]),
    ...questionFields,
  })
  .refine(({ scope, references }) => {
    const taskId = taskExceptionId(scope);

    return (
      taskId === null ||
      references.every((ref) => "taskId" in ref && ref.taskId === taskId)
    );
  });

export const evidenceKind = z.enum([
  "task",
  "execution_witness",
  "configuration",
  "instructions",
  "result",
  "check",
  "transcript",
  "tool_activity",
  "decision",
  "human_answer",
  "review",
  "diff",
  "commit",
  "artifact",
  "delivery",
  "memory",
  "knowledge",
  "correction",
]);

export const evidenceHandle = z.string().regex(/^E(?:[1-9]|1[0-9]|2[0-4])$/u);

/** Re-resolve exact revisions under their own grants. No excerpt or path is durable here. */
export const evidenceWitness = z.strictObject({
  handle: evidenceHandle,
  kind: evidenceKind,
  // Only set on a Run witness when its optional evidence was narrowed.
  evidenceSubset: z.literal(true).optional(),
  taskId: id.nullable(),
  runId: id.nullable(),
  sourceId: id,
  bindingSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
  revision: id.nullable(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable(),
});

export const contextManifest = z.strictObject({
  version: z.literal(1),
  sources: z
    .array(evidenceWitness)
    .max(24)
    .refine((entries) =>
      entries.every(({ handle }, index) => handle === `E${index + 1}`),
    ),
  restrictions: z.array(knowledgeAccessRestrictionSchema),
});

export type ConversationEnvelope = z.infer<typeof conversationEnvelope>;
export type ConversationScope = z.infer<typeof conversationScope>;
export type ContextManifest = z.infer<typeof contextManifest>;
export type EvidenceWitness = z.infer<typeof evidenceWitness>;
