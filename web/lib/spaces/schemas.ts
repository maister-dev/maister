import { z } from "zod";

import {
  SPACE_DISCUSSION_MAX_REFS,
  SPACE_DISCUSSION_SCOPE_KINDS,
  SPACE_DISCUSSION_TARGET_SCOPE_KINDS,
  SPACE_DISCUSSION_TURN_ACTIONS,
  SPACE_DISCUSSION_USER_BODY_MAX,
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
export const SPACE_SEQ_REGEX = /^(0|[1-9][0-9]{0,18})$/;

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
    ambientCompanyKnowledgeEnabled: z.boolean().optional(),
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

export const spaceMemberInviteBodySchema = spaceMemberSetBodySchema.extend({
  email: z
    .email()
    .max(254)
    .transform((value) => value.toLowerCase()),
});

export type SpaceMemberInviteBody = z.infer<typeof spaceMemberInviteBodySchema>;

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

export const spaceSeqSchema = z
  .string()
  .regex(SPACE_SEQ_REGEX, "Invalid sequence number");

export const spaceDiscussionTitleSchema = postgresTextSchema
  .min(1)
  .max(200)
  .regex(/\S/, "Discussion title must not be blank");

export const spaceDiscussionMessageBodySchema = postgresTextSchema
  .min(1)
  .max(SPACE_DISCUSSION_USER_BODY_MAX)
  .regex(/\S/, "Message body must not be blank");

export const spaceDiscussionMessageBodyOptionalEmptySchema = postgresTextSchema.max(
  SPACE_DISCUSSION_USER_BODY_MAX,
);

const queryBooleanSchema = z
  .union([z.boolean(), z.enum(["true", "false"])])
  .transform((value) =>
    typeof value === "boolean" ? value : value === "true",
  );

export const listSpaceDiscussionsQuerySchema = z
  .object({
    scopeKind: z.enum(SPACE_DISCUSSION_SCOPE_KINDS).optional(),
    scopeId: spaceUuidSchema.optional(),
    archived: queryBooleanSchema.default(false),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().regex(SPACE_CURSOR_REGEX).optional(),
  })
  .strict();

export const spaceDiscussionCreateBodySchema = z
  .object({
    scopeKind: z.enum(SPACE_DISCUSSION_SCOPE_KINDS),
    spaceId: spaceUuidSchema.nullable().optional(),
    projectId: spaceUuidSchema.nullable().optional(),
    title: spaceDiscussionTitleSchema.optional(),
    initialMessage: spaceDiscussionMessageBodySchema.optional(),
    selectedProjectIds: z
      .array(spaceUuidSchema)
      .max(SPACE_MAX_ACTIVE_PROJECTS)
      .optional(),
  })
  .strict();

export const spaceDiscussionCreateBodyWithAttachmentsSchema = z
  .object({
    scopeKind: z.enum(SPACE_DISCUSSION_SCOPE_KINDS),
    spaceId: spaceUuidSchema.nullable().optional(),
    projectId: spaceUuidSchema.nullable().optional(),
    title: spaceDiscussionTitleSchema.optional(),
    initialMessage: spaceDiscussionMessageBodyOptionalEmptySchema.optional(),
    selectedProjectIds: z
      .array(spaceUuidSchema)
      .max(SPACE_MAX_ACTIVE_PROJECTS)
      .optional(),
  })
  .strict();

export type SpaceDiscussionCreateBody = z.infer<
  typeof spaceDiscussionCreateBodySchema
>;

export const spaceDiscussionViewerStateBodySchema = z
  .object({
    expectedRevision: z.number().int().min(1).max(2_147_483_647),
    archived: z.boolean().optional(),
    readThroughSeq: spaceSeqSchema.optional(),
  })
  .strict();

export type SpaceDiscussionViewerStateBody = z.infer<
  typeof spaceDiscussionViewerStateBodySchema
>;

export const spaceDiscussionBindPreviewBodySchema = z
  .object({
    targetScopeKind: z.enum(SPACE_DISCUSSION_TARGET_SCOPE_KINDS),
    targetScopeId: spaceUuidSchema,
  })
  .strict();

export type SpaceDiscussionBindPreviewBody = z.infer<
  typeof spaceDiscussionBindPreviewBodySchema
>;

export const spaceDiscussionBindConfirmBodySchema = z
  .object({
    previewToken: postgresTextSchema.min(16).max(512),
    expectedScopeGeneration: z.number().int().min(1).max(2_147_483_647),
  })
  .strict();

export type SpaceDiscussionBindConfirmBody = z.infer<
  typeof spaceDiscussionBindConfirmBodySchema
>;

export const listSpaceDiscussionMessagesQuerySchema = z
  .object({
    afterSeq: spaceSeqSchema.optional(),
    beforeSeq: spaceSeqSchema.optional(),
    anchorMessageId: spaceUuidSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const spaceDiscussionMessageCreateBodySchema = z
  .object({
    expectedScopeGeneration: z.number().int().min(1).max(2_147_483_647),
    body: spaceDiscussionMessageBodySchema,
    clientMessageId: postgresTextSchema.min(1).max(128).optional(),
    selectedProjectIds: z
      .array(spaceUuidSchema)
      .max(SPACE_MAX_ACTIVE_PROJECTS)
      .optional(),
    refProjectIds: z
      .array(spaceUuidSchema)
      .max(SPACE_DISCUSSION_MAX_REFS)
      .optional(),
    refTaskIds: z
      .array(spaceUuidSchema)
      .max(SPACE_DISCUSSION_MAX_REFS)
      .optional(),
    invokeLibrarian: z.boolean().default(true),
  })
  .strict();

export const spaceDiscussionMessageCreateBodyWithAttachmentsSchema = z
  .object({
    expectedScopeGeneration: z.number().int().min(1).max(2_147_483_647),
    body: spaceDiscussionMessageBodyOptionalEmptySchema.default(""),
    clientMessageId: postgresTextSchema.min(1).max(128).optional(),
    selectedProjectIds: z
      .array(spaceUuidSchema)
      .max(SPACE_MAX_ACTIVE_PROJECTS)
      .optional(),
    refProjectIds: z
      .array(spaceUuidSchema)
      .max(SPACE_DISCUSSION_MAX_REFS)
      .optional(),
    refTaskIds: z
      .array(spaceUuidSchema)
      .max(SPACE_DISCUSSION_MAX_REFS)
      .optional(),
    invokeLibrarian: z.boolean().default(true),
  })
  .strict();

export type SpaceDiscussionMessageCreateBody = z.infer<
  typeof spaceDiscussionMessageCreateBodySchema
>;

export const spaceDiscussionTurnActionBodySchema = z
  .object({
    action: z.enum(SPACE_DISCUSSION_TURN_ACTIONS),
    expectedAttemptId: spaceUuidSchema,
    expectedStatus: z
      .enum([
        "queued",
        "running",
        "failed",
        "cancelled",
        "timed_out",
        "stale_scope",
      ])
      .optional(),
  })
  .strict();

export type SpaceDiscussionTurnActionBody = z.infer<
  typeof spaceDiscussionTurnActionBodySchema
>;
