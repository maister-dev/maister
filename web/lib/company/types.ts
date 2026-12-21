import { z } from "zod";

import { postgresTextSchema } from "@/lib/text-schema";

export const ownerSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("company"),
      companyId: postgresTextSchema.min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal("project"),
      projectId: postgresTextSchema.min(1).max(128),
    })
    .strict(),
]);

export type Owner = z.infer<typeof ownerSchema>;

export const vaultRevisionRestrictionSchema = z.strictObject({
  kind: z.literal("agent_vault_revision_v1"),
  vaultId: z.uuid(),
  noteId: z.uuid(),
  revisionId: z.uuid(),
  contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type VaultRevisionRestriction = z.infer<
  typeof vaultRevisionRestrictionSchema
>;

export const knowledgeAccessRestrictionSchema = z.union([
  ownerSchema,
  vaultRevisionRestrictionSchema,
  z.strictObject({
    kind: z.literal("project_visibility"),
    projectId: postgresTextSchema.min(1).max(128),
  }),
  z
    .object({
      kind: z.literal("stand_target"),
      companyId: postgresTextSchema.min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal("project_context"),
      projectId: postgresTextSchema.min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal("agent_memory"),
      projectId: postgresTextSchema.min(1).max(128),
      agentId: postgresTextSchema.min(1).max(192),
    })
    .strict(),
  z
    .object({
      kind: z.literal("assignment_input"),
      assignmentId: postgresTextSchema.min(1).max(128),
      inputRevision: z.number().int().positive().max(2147483647),
      inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({
      kind: z.literal("record"),
      recordId: postgresTextSchema.min(1).max(128),
    })
    .strict(),
]);
export const knowledgeRestrictionsSchema = z
  .array(knowledgeAccessRestrictionSchema)
  .max(256);
export type KnowledgeAccessRestriction = z.infer<
  typeof knowledgeAccessRestrictionSchema
>;
export type ExecutionContextRestriction = Extract<
  KnowledgeAccessRestriction,
  { kind: "project_context" | "project_visibility" | "agent_memory" }
>;
/** Server-captured source restrictions on an existing run; NULL remains unknown. */
export const knowledgeAccessCaptureSchema = z
  .object({
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    state: z.enum(["capturing", "complete", "unknown"]),
    generation: z.number().int().positive().max(2147483647),
    restrictions: knowledgeRestrictionsSchema,
  })
  .strict()
  .refine(
    ({ schemaVersion, restrictions }) =>
      schemaVersion === 2 ||
      !restrictions.some((source) => source.kind === "agent_vault_revision_v1"),
  );
export type KnowledgeAccessCapture = Readonly<
  z.infer<typeof knowledgeAccessCaptureSchema>
>;

/** Server-owned identity of the role that actually executes one Flow node attempt. */
export const nativeKnowledgeActorSchema = z
  .object({
    schemaVersion: z.literal(1),
    agentId: postgresTextSchema.min(1).max(192),
    packageInstallId: postgresTextSchema.min(1).max(128),
    packageName: postgresTextSchema.min(1).max(128),
    definitionSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type NativeKnowledgeActor = Readonly<
  z.infer<typeof nativeKnowledgeActorSchema>
>;

export const COMPANY_ACTIONS = [
  "knowledge:read",
  "knowledge:propose",
  "knowledge:review",
  "knowledge:confirm",
  "knowledge:manage",
  "specialists:read",
  "specialists:manage",
  "assignments:read",
  "assignments:submit",
  "assignments:update",
  "assignments:answer",
  "assignments:accept",
  "assignments:cancel",
  "assignments:recover",
  "assignments:delegate",
  "targets:read",
  "targets:logs",
  "targets:restart",
  "targets:recover",
  "targets:manage",
  "hosts:manage",
] as const;

export type CompanyAction = (typeof COMPANY_ACTIONS)[number];
/** Historical evidence of one explicit company action; current writes always recheck the live grant. */
export type CompanyGrantWitness = Readonly<{
  kind: "company_grant";
  owner: Extract<Owner, { kind: "company" }>;
  authorityId: string;
  revision: number;
  action: CompanyAction;
}>;
export const CONFIRMATION_CLASSES = [
  "assertion",
  "observation",
  "decision",
  "procedure",
] as const;
export type ConfirmationClass = (typeof CONFIRMATION_CLASSES)[number];
