import { z } from "zod";

import {
  SPACE_MAX_ACTIVE_PROJECTS,
  SPACE_OVERVIEW_GROUP_BY,
  SPACE_REFERENCE_KINDS,
  SPACE_ROLES,
  SPACE_STATUSES,
} from "./types";

import { postgresTextSchema } from "@/lib/text-schema";

export const SPACE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/;
export const SPACE_CURSOR_REGEX = /^[A-Za-z0-9_-]{1,256}$/;
export const SPACE_IF_MATCH_REGEX = /^"?[1-9][0-9]{0,9}"?$/;
export const SPACE_IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{8,128}$/;
export const SPACE_DIGEST_REGEX = /^[a-f0-9]{64}$/;

export const spaceUuidSchema = z.string().uuid();

export const spaceSlugSchema = postgresTextSchema
  .min(2)
  .max(64)
  .regex(SPACE_SLUG_REGEX, "Invalid space slug");

export const spaceNameSchema = postgresTextSchema
  .min(1)
  .max(120)
  .regex(/\S/, "Space name must not be blank");

export const spaceDescriptionSchema = postgresTextSchema.max(4000);

export const spaceCreateBodySchema = z
  .object({
    slug: spaceSlugSchema,
    name: spaceNameSchema,
    description: spaceDescriptionSchema.optional(),
    projectIds: z
      .array(spaceUuidSchema)
      .max(SPACE_MAX_ACTIVE_PROJECTS)
      .optional(),
  })
  .strict();

export type SpaceCreateBody = z.infer<typeof spaceCreateBodySchema>;

export const spacePatchRenameBodySchema = z
  .object({
    action: z.literal("rename"),
    name: spaceNameSchema,
    description: spaceDescriptionSchema.optional(),
  })
  .strict();

export const spacePatchRetireBodySchema = z
  .object({
    action: z.literal("retire"),
  })
  .strict();

export const spacePatchRestoreBodySchema = z
  .object({
    action: z.literal("restore"),
  })
  .strict();

export const spacePatchOrphanOwnerRecoveryBodySchema = z
  .object({
    action: z.literal("orphan_owner_recovery"),
    targetUserId: spaceUuidSchema,
    reason: postgresTextSchema
      .min(1)
      .max(2000)
      .regex(/\S/, "Recovery reason must not be blank"),
  })
  .strict();

export const spacePatchBodySchema = z.discriminatedUnion("action", [
  spacePatchRenameBodySchema,
  spacePatchRetireBodySchema,
  spacePatchRestoreBodySchema,
  spacePatchOrphanOwnerRecoveryBodySchema,
]);

export type SpacePatchBody = z.infer<typeof spacePatchBodySchema>;

export const spaceProjectEnrollBodySchema = z
  .object({
    roleLabel: postgresTextSchema
      .min(1)
      .max(64)
      .regex(/\S/, "Role label must not be blank")
      .optional(),
  })
  .strict();

export type SpaceProjectEnrollBody = z.infer<
  typeof spaceProjectEnrollBodySchema
>;

export const spaceMemberSetBodySchema = z
  .object({
    role: z.enum(SPACE_ROLES),
  })
  .strict();

export type SpaceMemberSetBody = z.infer<typeof spaceMemberSetBodySchema>;

export const spaceReferenceLinkBodySchema = z
  .object({
    refKind: z.enum(SPACE_REFERENCE_KINDS),
    projectId: spaceUuidSchema.nullable().optional(),
    targetId: postgresTextSchema
      .min(1)
      .max(256)
      .regex(/\S/, "Target id must not be blank"),
    targetRevision: z.number().int().min(1).nullable().optional(),
    targetDigest: z
      .string()
      .regex(SPACE_DIGEST_REGEX, "Invalid SHA-256 digest")
      .nullable()
      .optional(),
  })
  .strict();

export type SpaceReferenceLinkBody = z.infer<
  typeof spaceReferenceLinkBodySchema
>;

export const listSpacesQuerySchema = z
  .object({
    status: z.enum(SPACE_STATUSES).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().regex(SPACE_CURSOR_REGEX).optional(),
  })
  .strict();

export const spaceOverviewQuerySchema = z
  .object({
    groupBy: z.enum(SPACE_OVERVIEW_GROUP_BY).default("initiative"),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().regex(SPACE_CURSOR_REGEX).optional(),
  })
  .strict();
